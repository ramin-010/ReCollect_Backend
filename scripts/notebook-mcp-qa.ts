// Local disposable QA only. Run with ts-node --transpile-only after building mcp and notebook-lab.
import { prisma } from '../src/db/prisma';
import { createApiToken, revokeApiToken } from '../src/services/apiTokens/apiTokens.service';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

export async function localMcp(userId:string, run:(call:(name:string,args:object,error?:boolean)=>Promise<string>)=>Promise<void>) {
    const db=new URL(process.env.DATABASE_URL!);
    assert.ok(['localhost','127.0.0.1'].includes(db.hostname)&&db.port==='5433'&&process.env.NODE_ENV!=='production');
    const url=pathToFileURL(path.resolve(__dirname,'../../mcp/dist/embedded.js')).href;
    const {openCatalogue}=await (new Function('url','return import(url)'))(url);
    const credential=await createApiToken(userId,{name:'Codex notebook (local)',scopes:['read','docs:write']});
    try {
        // Only a catalogue told so lists notebook ink (mcp ServerOptions.notebookInk); this dev backend paints it.
        const catalogue=await openCatalogue({baseUrl:'http://127.0.0.1:8002',agentName:'Codex notebook',token:credential.token,timeoutMs:45000,notebookInk:true});
        try {
            await run(async(name,args,error=false)=>{
                const result=await catalogue.call(name,args);
                if(result.isError!==error) throw Error(name+' unexpected response '+result.text.slice(0,250));
                return result.text;
            });
        } finally { await catalogue.close(); }
    } finally { await revokeApiToken(userId,credential._id); }
}

async function test() {
    const db=new URL(process.env.DATABASE_URL!);
    assert.ok(['localhost','127.0.0.1'].includes(db.hostname)&&db.port==='5433');
    const qa=await prisma.user.findFirstOrThrow({where:{email:'qa@recollect.local'},select:{id:true}});
    await localMcp(qa.id,async call=>{
        const created=await call('create_doc',{title:'Notebook MCP regression',markdown:'## Original\n\nKeep these words.'});
        const docId=created.match(/· id (\w+)/)?.[1];
        assert.ok(docId);
        try {
            const drawing={ops:[{type:'path',id:'wave',d:'M0 20 Q80 120 160 20',color:'blue',arrow:14,group:'pair'},{type:'text',id:'tag',text:'Hi',group:'pair'},{type:'text',id:'keep',text:'Unrelated',x:300}]};
            const added=await call('add_canvas',{docId,drawing});
            const canvasId=added.match(/cv_[\w-]{12}/)?.[0];
            assert.ok(canvasId);
            const preview=()=>call('preview_diagram',{docId,canvasId,theme:'dark'});
            assert.ok((await call('read_doc',{docId})).includes('Notebook drawings ('+canvasId+')'));
            const first=await preview();
            assert.ok(first.includes('[image]')&&first.includes('Hi')&&first.includes('"pair"'));
            const revision=first.match(/Revision (\S+)/)?.[1];
            const edit={docId,canvasId,revision,drawing:{ops:[{type:'move',id:'pair',dx:40,dy:60},{type:'relabel',id:'tag',text:'Updated'},{type:'recolor',id:'wave',color:'green'}]}};
            const result=await call('update_canvas',edit);
            const next=await preview();
            assert.ok(next.includes('Updated')&&next.includes('Unrelated')&&next.includes('"color":"green"'));
            assert.match(await call('update_canvas',edit,true),/changed|preview/i);
            assert.match(await call('update_canvas',{docId,canvasId,add:'a --> b'},true),/drawing|preview/i);
            await call('undo_edit',{editId:result.match(/"editId":"(\w+)"/)?.[1]});
            assert.equal(await preview(),first);
            console.log('Add, grouped move, relabel, stale and hidden edits, Undo passed');
            const board=await call('add_canvas',{docId,diagram:'A[Entry] --> B[Exit]'});
            const classic=board.match(/cv_[\w-]{12}/)?.[0];
            assert.ok(classic);
            const see=()=>call('preview_diagram',{docId,canvasId:classic});
            const before=await see();
            const args={docId,canvasId:classic,drawing,revision:before.match(/Revision (\S+)/)?.[1]};
            assert.match(await call('update_canvas',args,true),/convert/);
            const converted=await call('update_canvas',{...args,convert:true});
            assert.ok((await see()).includes('Notebook canvas'));
            await call('undo_edit',{editId:converted.match(/"editId":"(\w+)"/)?.[1]});
            assert.equal(await see(),before);
            assert.ok((await call('read_doc',{docId})).includes('Keep these words.'));
            console.log('Classic conversion, original board and text restoration passed');
        } finally { await call('trash_doc',{docId}); }
    });
}
if (require.main===module) test().catch(e=>{console.error(e.message.slice(0,320));process.exitCode=1}).finally(async()=>{await prisma.$disconnect();process.exit(process.exitCode||0);});
