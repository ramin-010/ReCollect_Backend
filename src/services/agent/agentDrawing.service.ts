import * as Y from 'yjs';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import ErrorResponse from '../../utils/errorResponse';
import { hasBlocks, readBlocks, type DocBlock } from '../docs/blocks/serverEditor';
import { insert } from '../docs/blocks/docOps';
import { newCanvasId, readBoard, writeBoard } from '../docs/canvas';
import { stateBytes, type DocState } from '../docs/docState';
import { quoted, type AgentActor } from './agentEditLog';
import { logDocChange, requireEditableDoc } from './agentDocs.service';
import { liveDocument, withLiveDoc } from './liveDoc';
import { drawingSchema } from './drawingSchema';

export const inkRequest = z.object({
    drawing: drawingSchema, revision: z.string().min(1).max(100).optional(),
    convert: z.boolean().optional(), height: z.number().int().min(240).max(1400).optional(),
    afterBlockId: z.string().min(1).max(128).optional(),
}).strict();
type Input = z.infer<typeof inkRequest>;
type Shape = {typeName:string; id:string; type:string; x:number; y:number; parentId:string; isLocked:boolean; props:{richText?:unknown;color?:string}};
type Snapshot = {revision:string; scene:{store:Record<string,Shape>}; light:string; dark:string; width:number; height:number};
const drawingMap = (doc:Y.Doc,id:string) => doc.getMap<Snapshot>('canvas:'+id+':drawing');
export const inkSnapshot = (doc:Y.Doc,id:string) => drawingMap(doc,id).get('snapshot');
function revision(doc:Y.Doc,id:string) {
    return inkSnapshot(doc,id)?.revision ?? 'board-'+createHash('sha256').update(JSON.stringify(readBoard(doc,id))).digest('hex');
}
function plain(node:unknown):string {
    if (!node || typeof node!=='object') return '';
    const {text,content}=node as {text?:unknown;content?:unknown};
    return typeof text==='string'?text:Array.isArray(content)?content.map(plain).join(''):'';
}

export function drawingPreview(row:{id:string;yjsState:DocState|null},id:string,theme:'light'|'dark') {
    const live=liveDocument(row.id);
    const doc=live??new Y.Doc();
    try {
        if (!live && row.yjsState) Y.applyUpdate(doc,stateBytes(row.yjsState));
        const snapshot=inkSnapshot(doc,id);
        if (!snapshot) return {revision:revision(doc,id)};
        const png=snapshot[theme];
        if (!png?.startsWith('data:image/png;base64,')) throw new ErrorResponse(409,'Drawing has no saved preview');
        const data=png.slice(22);
        const header=Buffer.from(data.slice(0,40),'base64');
        const shapes=Object.values(snapshot.scene.store).filter(s=>s.typeName==='shape').map(s=>({
            id:s.id.slice(6), type:s.type, x:Math.round(s.x), y:Math.round(s.y),
            ...(s.parentId.startsWith('shape:')?{group:s.parentId.slice(6)}:{}),
            ...(s.props.color ? {color:s.props.color} : {}),
            ...(s.isLocked?{locked:true}:{}), ...(s.type==='text'?{text:plain(s.props.richText)}:{}),
        }));
        return {revision:snapshot.revision,drawing:{canvasId:id,png:data,width:header.readUInt32BE(16),height:header.readUInt32BE(20),shapes}};
    } finally { if (!live) doc.destroy(); }
}

let busy=false;
// Only the local development stack has the isolated studio and Chromium.
// No credentials, URLs, file names or executable code come from the caller.
async function render(scene:Snapshot['scene']|undefined,ops:Input['drawing']['ops']):Promise<Snapshot> {
    if (process.env.NODE_ENV==='production') throw new ErrorResponse(503,'Notebook rendering is available on local development only');
    if (busy) throw new ErrorResponse(429,'Drawing renderer busy. Retry shortly.');
    busy=true;
    try {
        return await new Promise<Snapshot>((resolve,reject)=>{
            const env:NodeJS.ProcessEnv={};
            for (const name of ['SystemRoot','PATH','TEMP','TMP','LOCALAPPDATA','USERPROFILE','HOME']) env[name]=process.env[name];
            const child=spawn(process.execPath,['render.mjs','agent'],{
                cwd:path.resolve(__dirname,'../../../../recollect/notebook-lab'), env, windowsHide:true, timeout:35000,
                stdio:['pipe','pipe','ignore'],
            });
            let output='';
            child.stdout.setEncoding('utf8');
            child.stdout.on('data',(chunk:string)=>{
                output+=chunk;
                if (output.length>6000000) child.kill();
            });
            const unavailable=()=>reject(new ErrorResponse(503,'Notebook renderer unavailable. Check the local studio build and Chromium.'));
            child.on('error',unavailable);
            child.stdin.on('error',()=>child.kill());
            child.on('close',code=>{
                if (output.length>5999900) return reject(new ErrorResponse(413,'Drawing too large. Use fewer strokes.'));
                if (code!==0) return unavailable();
                try {
                    const result=JSON.parse(output);
                    if (result.error || !result.scene?.store || !result.dark || !result.light)
                        return reject(new ErrorResponse(400,result.error||'Invalid drawing'));
                    resolve({...result,version:1,revision:randomUUID()});
                } catch { unavailable(); }
            });
            child.stdin.end(JSON.stringify({scene,ops}));
        });
    } finally { busy=false; }
}

function check(doc:Y.Doc,id:string,input:Input,create:boolean) {
    if (!hasBlocks(doc)) throw new ErrorResponse(409,'Open the doc in the current editor first.');
    if (create) return;
    let matches=0;
    function walk(blocks:DocBlock[],locked=false) {
        for (const block of blocks) {
            const frozen=locked||block.props.locked===true||block.props.locked==='true';
            if (block.type==='canvas' && block.props.canvasId===id) {
                if (frozen) throw new ErrorResponse(409,'Canvas is locked');
                matches++;
            }
            walk(block.children,frozen);
        }
    }
    walk(readBlocks(doc));
    if (matches!==1) throw new ErrorResponse(409,'Expected exactly one canvas with that id');
    if (revision(doc,id)!==input.revision) throw new ErrorResponse(409,'Canvas changed. Run preview_diagram again.');
    const saved=inkSnapshot(doc,id);
    if (!!saved===!!input.convert) throw new ErrorResponse(409,saved?'Already a drawing. Omit convert.':'Use convert:true to redraw this classic board.');
    return saved?.scene;
}

export async function drawForAgent(actor:AgentActor,docId:string,target:string,input:Input) {
    const create=target==='new';
    if (create ? (input.convert!==undefined||input.revision!==undefined) : (!input.revision||input.afterBlockId!==undefined||input.height!==undefined))
        throw new ErrorResponse(400,'For an edit send revision from preview_diagram. Placement is only for new drawings.');
    const id=create?newCanvasId():target;
    await requireEditableDoc(docId,actor.userId);
    const scene=await withLiveDoc(docId,actor.agentName,live=>check(live.doc,id,input,create));
    const snapshot=await render(scene,input.drawing.ops);
    // Permissions and the revision can change while painting. Recheck before
    // committing a single live transaction. Keep original graph maps for Undo.
    const row=await requireEditableDoc(docId,actor.userId);
    const change=await withLiveDoc(docId,actor.agentName,live=>{
        check(live.doc,id,input,create);
        return live.apply(()=>{
            if (create) {
                insert(live.doc,[{type:'canvas',props:{canvasId:id,height:input.height??440}}],
                    input.afterBlockId?{after:input.afterBlockId}:{at:'end'});
                writeBoard(live.doc,id,{nodes:[{id:'n_'+randomUUID().slice(0,12),shape:'text',text:'Notebook drawing · Open in Kaaga Docs',
                    x:0,y:0,w:340,h:60,color:'default',z:0}],edges:[]});
            }
            drawingMap(live.doc,id).set('snapshot',snapshot);
        });
    });
    const editId=await logDocChange(actor,docId,change,'doc_canvas_update',(create?'Added':'Updated')+' a drawing in '+quoted(row.title));
    return {id:docId,canvasId:id,revision:snapshot.revision,editId};
}
