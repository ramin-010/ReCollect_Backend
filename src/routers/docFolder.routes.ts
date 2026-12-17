import express, { RequestHandler } from 'express';
import authMiddleware from '../middlwares/auth';
import { scopeByMethod } from '../middlwares/scopes';
import { getFolders, patchFolder, postFolder, removeFolder } from '../controllers/docFolder.controller';

// DOC_FOLDERS_PLAN §4.1: folders in the docs list. Cookie only: no token route lists these paths (tokenRoutes.ts is
// default-deny); agents get /api/agent/doc-folders in stage 3.
const router = express.Router();
const auth: RequestHandler[] = [authMiddleware as RequestHandler, scopeByMethod('docs:write')];

router.get('/', auth, getFolders);
router.post('/', auth, postFolder);
router.patch('/:id', auth, patchFolder);
router.delete('/:id', auth, removeFolder);

export default router;
