// JWT + auth cookies, exactly as the Mongo version set them (userSchema.getSignedJwtToken and
// auth.controller sendTokenResponse/logout). Tests sign cookies with signAuthToken() too.
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { CookieOptions, Request, Response } from 'express';
import ErrorResponse from '../../utils/errorResponse';
import { serializeUser, type SafeUserRow } from '../../db/serializers';
import { prisma } from '../../db/prisma';

export const AUTH_COOKIE_NAME = 'token';
/** Non-HTTP-only hint cookie, readable by frontend JS for instant routing. */
export const AUTH_HINT_COOKIE_NAME = 'auth_hint';

/** What a session that may renew itself also carries. `since`: when the person signed in (seconds). `pw`: a fingerprint of the password it was opened with. */
interface SessionMarks {
    since: number;
    pw: string;
}

/** Signs `{ id }` (and the marks of a session that may renew itself) with JWT_SECRET, expiring after JWT_EXPIRE (default 30d). */
export function signAuthToken(userId: string, marks?: SessionMarks): string {
    if (!process.env.JWT_SECRET) {
        throw new Error('JWT_SECRET is not defined in environment variables');
    }
    return jwt.sign({ id: userId, ...marks }, process.env.JWT_SECRET, {
        expiresIn: process.env.JWT_EXPIRE || '30d',
    } as jwt.SignOptions);
}

/**
 * The cookies' flags (hosting P1-6). COOKIE_SAMESITE (lax, strict or none) sets SameSite; unset,
 * today's: none in production (an API on another site), lax in dev. Production on one site
 * (kaaga.in and api.kaaga.in) sets lax. No Domain unless COOKIE_DOMAIN is set, and only in production (as before):
 * the cookie stays on the API's own host. COOKIE_DOMAIN may list several (".kaaga.in,.re-collect.in", while the old
 * address still serves): the one the request's host belongs to is used, none when it belongs to none (a browser
 * refuses a cookie for another site, which would sign no one in).
 */
export function cookieDomainFor(list: string | undefined, host: string | undefined): string | undefined {
    const domains = (list ?? '').split(',').map((d) => d.trim()).filter(Boolean);
    if (!domains.length) return undefined;
    if (!host) return domains[0];
    const h = host.toLowerCase();
    return domains.find((d) => {
        const bare = d.replace(/^\./, '').toLowerCase();
        return h === bare || h.endsWith(`.${bare}`);
    });
}

function cookieEnv(host?: string) {
    const isProduction = process.env.NODE_ENV === 'production';
    const cookieDomain = isProduction ? cookieDomainFor(process.env.COOKIE_DOMAIN, host) : undefined;
    const set = process.env.COOKIE_SAMESITE?.trim().toLowerCase();
    const sameSite: 'lax' | 'strict' | 'none' = set === 'lax' || set === 'strict' || set === 'none' ? set : isProduction ? 'none' : 'lax';
    return { isProduction, cookieDomain, sameSite };
}

/** Options for the `token` and `auth_hint` cookies (JWT_COOKIE_EXPIRE is in days). */
export function authCookieOptions(now: number = Date.now(), host?: string): { token: CookieOptions; hint: CookieOptions } {
    if (!process.env.JWT_COOKIE_EXPIRE) {
        throw new ErrorResponse(400, 'JWT_COOKIE_EXPIRE is undefined');
    }
    const days = parseInt(process.env.JWT_COOKIE_EXPIRE);
    const maxAge = days * 24 * 60 * 60 * 1000;
    const { isProduction, cookieDomain, sameSite } = cookieEnv(host);

    return {
        token: {
            expires: new Date(now + maxAge),
            httpOnly: true,
            secure: isProduction, // Needs to be false for local HTTP testing
            sameSite,
            domain: cookieDomain,
        },
        hint: {
            httpOnly: false,
            secure: isProduction,
            sameSite,
            expires: new Date(now + maxAge),
            domain: cookieDomain,
        },
    };
}

/** The password's fingerprint, or null when there is no such user. Keyed, so the token says nothing about the hash. */
async function passwordMark(userId: string): Promise<string | null> {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { password: true } });
    if (!user) return null;
    return crypto.createHmac('sha256', process.env.JWT_SECRET ?? '').update(`${userId}:${user.password ?? ''}`).digest('base64url').slice(0, 22);
}

function setAuthCookies(res: Response, token: string): void {
    const options = authCookieOptions(Date.now(), res.req?.hostname);
    res.cookie(AUTH_COOKIE_NAME, token, options.token).cookie(AUTH_HINT_COOKIE_NAME, '1', options.hint);
}

/** Sign a token for the user, set both cookies and send `{ success: true, data: <user> }`. */
export async function sendTokenResponse(user: SafeUserRow, statusCode: number, res: Response): Promise<void> {
    const pw = await passwordMark(user.id);
    setAuthCookies(res, signAuthToken(user.id, pw ? { since: Math.floor(Date.now() / 1000), pw } : undefined));
    res.status(statusCode).json({
        success: true,
        data: serializeUser(user),
    });
}

/** A session is renewed once a day at most, and never past this long after the sign-in itself. */
export const RENEW_AFTER_S = 24 * 60 * 60;
export const SESSION_MAX_S = 365 * 24 * 60 * 60;

/**
 * A session that is used stays signed in (PHONE_APP_RN_PLAN P7b): GET /api/get-me, which the website and the phone app
 * call when they open, puts a fresh token in the cookies of a session older than a day. Before, everyone was signed out
 * 30 days after signing in, however often they came.
 * Only a session opened with the password the account has now is renewed: one from before a password change runs out
 * within JWT_EXPIRE, as it always did. A token without the marks (signed before this) is not renewed either.
 * The caller has let the request in already (authMiddleware). True when a new token went out.
 */
export async function renewSession(req: Request, res: Response): Promise<boolean> {
    if (req.auth?.via !== 'cookie') return false;
    const now = Math.floor(Date.now() / 1000);
    const token = jwt.verify(req.cookies.token, process.env.JWT_SECRET as string) as { id: string; iat?: number; since?: unknown; pw?: unknown };
    const { id, iat, since, pw } = token;
    if (typeof iat !== 'number' || typeof since !== 'number' || typeof pw !== 'string') return false;
    if (now - iat < RENEW_AFTER_S || now - since >= SESSION_MAX_S) return false;
    if ((await passwordMark(id)) !== pw) return false;
    setAuthCookies(res, signAuthToken(id, { since, pw }));
    return true;
}

/** Expire both auth cookies (logout). */
export function clearAuthCookies(res: Response): void {
    const { isProduction, cookieDomain, sameSite } = cookieEnv(res.req?.hostname);

    res.cookie(AUTH_COOKIE_NAME, '', {
        httpOnly: true,
        expires: new Date(0),
        secure: isProduction,
        sameSite,
        domain: cookieDomain,
    });

    // Clear the auth hint cookie too
    res.cookie(AUTH_HINT_COOKIE_NAME, '', {
        httpOnly: false,
        expires: new Date(0),
        secure: isProduction,
        sameSite,
        domain: cookieDomain,
    });
}
