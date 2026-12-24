// GET /api/docs/previews (every doc's first screen, small) and GET /api/docs/:id/drawing/:canvasId (a drawing's picture).
import type { NextFunction, Request, Response } from 'express';
import { requireUser } from '../middlwares/auth';
import ErrorResponse from '../utils/errorResponse';
import { docPreviews, drawingPicture } from '../services/docs/docPreviews.service';

export const getDocPreviews = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        res.status(200).json({ success: true, data: await docPreviews(requireUser(req).id) });
    } catch (err) {
        next(err);
    }
};

/** GET /api/docs/:id/drawing/:canvasId?theme=dark&v=<revision>: a drawing's picture, for the miniature pages. */
export const getDrawingPicture = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        const png = await drawingPicture(requireUser(req).id, String(req.params['id'] ?? ''), String(req.params['canvasId'] ?? ''), req.query['theme'] === 'light' ? 'light' : 'dark');
        if (!png) throw new ErrorResponse(404, 'Drawing not found');
        res.set({
            'Content-Type': 'image/png',
            // The address names the revision, so the browser may keep it; only this person's browser.
            'Cache-Control': 'private, max-age=31536000, immutable',
            'Cross-Origin-Resource-Policy': 'same-site',
        });
        res.status(200).send(png);
    } catch (err) {
        next(err);
    }
};
