import ErrorResponse from "../utils/errorResponse";
import { Request, Response, NextFunction } from "express";
import { mapPrismaError } from "../db/errors";
import { mapLearningError } from "../services/learning/http";
import { AiHttpError } from "../services/claude/errors";
import { recordRefusal } from "../services/owner/refusals.service";

/**
 * ECOSYSTEM_AUDIT_PLAN rule 2: a 4xx answered to an unattended client (a token: the Claude Code hook, the MCP tools,
 * the phone) used to leave no trace anywhere a person looks (the hook logs one line on the PC; the server logged 5xx
 * only), so a refused payload went unseen for days. One line per refusal: the status, the route, the agent and the
 * first issue; never the body.
 */
export function logRefusal(req: Request, statusCode: number, message: unknown): void {
  if (statusCode < 400 || statusCode >= 500 || statusCode === 401 || statusCode === 404) return;
  if (req.auth?.via !== 'token' || !req.user) return;
  const issue = typeof message === 'string' ? message.replace(/\s+/g, ' ').slice(0, 200) : '';
  // The route as the router wrote it (`/api/sessions/by-key/:key`), so ids and keys stay out of the row.
  // (An error handler's own baseUrl is the app's, so the mount comes from the URL: its segments before the route's.)
  const url = (req.originalUrl || '').split('?')[0] ?? '';
  const routePath = typeof req.route?.path === 'string' ? req.route.path : '';
  const depth = routePath.split('/').length - 1;
  const route = `${req.method} ${routePath && depth > 0 ? `${url.split('/').slice(0, -depth).join('/')}${routePath}` : url}`;
  const agent = req.auth.agentName ?? '';
  if (process.env.NODE_ENV !== 'test') console.error(`[refusal] ${statusCode} ${route} user=${req.user.id} agent="${agent}" ${issue}`);
  recordRefusal({ userId: req.user.id, status: statusCode, route, agent, issue });
}

const errorHandler = (err : any, req : Request, res : Response, next: NextFunction) =>{
  // AI routes (/api/recall, /api/ai): { success: false, code, message }. The services log 5xx causes.
  if (err instanceof AiHttpError) {
    logRefusal(req, err.statusCode, err.message);
    res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });
    return;
  }


  // Learning endpoints (LEARNING_SPEC §2): { message, code } with the engine's code → HTTP mapping.
  const learningError = mapLearningError(err);
  if (learningError) {
    if (learningError.statusCode >= 500) console.error(err.stack);
    else logRefusal(req, learningError.statusCode, learningError.message);
    res.status(learningError.statusCode).json({ message: learningError.message, code: learningError.code });
    return;
  }

    let error = {...err}
   error.message = err.message;

  // Prisma (ported modules): same status codes/messages the Mongo errors below produced.
  // P2002 → 400 duplicate, P2025 → 404, P2003 → 404, validation → 400. See src/db/errors.ts.
  const prismaError = mapPrismaError(err);
  if (prismaError) {
    error = new ErrorResponse(prismaError.statusCode, prismaError.message);
  }

  // Mongoose (modules not ported yet)
  // Mongoose Bad ObjectId
  else if (err.name === 'CastError') {
    const message = `Resource not found with id of ${err.value}`;
    error = new ErrorResponse( 404, message);
  }
  // Mongoose Validation Error
  else if (err.name === 'ValidationError') {
    const message = Object.values(err.errors).map((val : any) => val.message);
    error = new ErrorResponse(400,  message.join(", "));
  }
  // Mongoose Duplicate Key
  if (err.code === 11000) {
    const field = Object.keys(err.keyValue);
    const message = `Duplicate field value entered: ${field}`;
    error = new ErrorResponse(400, message);
  }

  // A body the parser refused (too large: 413; malformed: 400) keeps its 4xx (http-errors marks those
  // `expose`); spreading the error above loses it, so it used to answer 500.
  const parserStatus = err?.expose === true && typeof err?.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 0;
  const statusCode = error.statusCode || parserStatus || 500;
  logRefusal(req, statusCode, error.message);
  if (process.env.NODE_ENV === 'production') {
    // Hosting P1-7: a failure's kind and where it happened, never its message (a database error can
    // quote what was sent) and never the request; the request log already has the 4xx.
    if (statusCode >= 500) {
      const frames = String(err?.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 8).join('\n');
      console.error(`[error] ${statusCode} ${req.method} ${(req.originalUrl || '').split('?')[0]} ${err?.name ?? 'Error'}${typeof err?.code === 'string' ? ` ${err.code}` : ''}\n${frames}`);
    }
  } else if (process.env.NODE_ENV !== 'test' || statusCode >= 500) {
    // Tests: keep the output readable; expected 4xx errors are not logged.
    console.error(err.stack);
  }

  // Send response
  res.status(statusCode).json({
    message: error.message || 'Server Error'
  });
}

export default errorHandler;
