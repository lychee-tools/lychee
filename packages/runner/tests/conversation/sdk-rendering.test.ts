/** Observe the SDK boundary in an isolated declaration-only process; no services or unbounded stress. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { hangGuardMs } from "../hang-guard.ts";

const run = promisify(execFile);
test("public factories pass full schemas and descriptions to SDK rendering and report SDK failures", async t => {
  const directory = await mkdtemp(join(tmpdir(), "remodel-sdk-render-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sdk = import.meta.resolve("@earendil-works/pi-codemode");
  const runner = new URL("../../conversation/", import.meta.url).href;
  const shim = pathToFileURL(join(directory, "sdk.mjs")).href;
  await writeFile(new URL(shim), `export * from ${JSON.stringify(sdk)};
    import { renderDeclarations as render, schemaToType as type } from ${JSON.stringify(sdk)};
    export function renderDeclarations(options) {
      if(globalThis.sdkFailure === 'declarations') throw new Error('synthetic SDK declaration failure');
      globalThis.sdkObserved.push({kind:'declarations',globals:options.globals.map(({name,description,inputSchema,outputSchema})=>({name,description,inputSchema,outputSchema}))});
      return render(options);
    }
    export function schemaToType(schema,...options) {
      if(globalThis.sdkFailure === 'type') throw new Error('synthetic SDK type failure');
      globalThis.sdkObserved.push({kind:'type',schema,options});
      return type(schema,...options);
    }`, { mode: 0o600 });
  const script = `import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    globalThis.fetch=()=>{throw new Error('No network');};
    globalThis.sdkObserved=[]; let binds=0;
    registerHooks({resolve(specifier,context,next){
      if(specifier==='@earendil-works/pi-codemode' && context.parentURL?.startsWith(${JSON.stringify(new URL("../../", import.meta.url).href)}))
        return {url:${JSON.stringify(shim)},shortCircuit:true};
      return next(specifier,context);
    }});
    const root=${JSON.stringify(runner)};
    const {captureOperationRegistry}=await import(root+'operations.ts');
    const {assembleAgentTools}=await import(root+'agent-tools.ts');
    const {renderCodeDeclarations}=await import(root+'codemode/tool.ts');
    const {captureTools}=await import(root+'tools.ts');
    const input={type:'object',description:'Input root purpose',properties:{
      note:{type:'string',description:'Field purpose'},
      choice:{description:'Nullable purpose',anyOf:[{type:'object',description:'Branch purpose',properties:{id:{type:'string',description:'Identity purpose'}},required:['id'],additionalProperties:false},{type:'null'}]},
      dictionary:{type:'object',description:'Dictionary purpose',patternProperties:{'^x':{type:'string',description:'Entry purpose'}},additionalProperties:false},
      literal:{const:{description:'Literal data'},description:'Literal purpose'}
    },required:['note','choice','dictionary','literal'],additionalProperties:false};
    const output={description:'Output root purpose',anyOf:[input,{type:'null'}]};
    const before=JSON.stringify({input,output});
    const inspect={description:'Whole method purpose',kind:'read',inputSchema:input,outputSchema:output};
    const write={description:'Synthetic write',kind:'write',inputSchema:{type:'object',properties:{},additionalProperties:false},outputSchema:output};
    const options={name:'query',description:'Synthetic',expose:['ordinary']};
    const {agent}=captureOperationRegistry({ordinary:{description:'Inspect or write synthetic objects.',operations:{inspect,write},async createClient(){binds++;assert.fail('No service factory');}}},options);
    const tools=assembleAgentTools(agent); captureTools(tools);
    assert.ok(!tools[0].description.includes('Field purpose'));
    const docs=tools.find(t=>t.name==='load_api').execute({module:'ordinary',methods:['inspect']},{});
    assert.deepEqual(JSON.parse(JSON.stringify(docs)).result.methods[0],{name:'inspect',description:inspect.description,kind:'read',parameters:input,resultSchema:output});
    const standalone=renderCodeDeclarations(agent);
    const observed=globalThis.sdkObserved.find(x=>x.kind==='declarations').globals.find(x=>x.name==='ordinary.inspect');
    assert.deepEqual(JSON.parse(JSON.stringify(observed)),{name:'ordinary.inspect',description:'Whole method purpose',inputSchema:input,outputSchema:output});
    assert.ok(globalThis.sdkObserved.some(x=>x.kind==='type'&&JSON.stringify(x.schema)===JSON.stringify(output)));
    assert.ok(globalThis.sdkObserved.filter(x=>x.kind==='type').every(x=>x.options.length===0),'Runner sets no SDK maxChars option');
    assert.equal(JSON.stringify({input,output}),before);
    assert.ok(standalone.includes('Field purpose'));
    assert.ok(!standalone.includes('Input root purpose'),'SDK does not display root descriptions');
    assert.ok(!standalone.includes('Branch purpose'),'SDK does not display branch descriptions');
    globalThis.sdkFailure='declarations';
    assert.throws(()=>renderCodeDeclarations(agent),/synthetic SDK declaration failure/);
    globalThis.sdkFailure='type';
    assert.throws(()=>captureTools(tools),/synthetic SDK type failure/);
    assert.equal(binds,0); console.log('SDK boundary checked');`;
  const result = await run(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script], {
    env: { ...process.env, NODE_OPTIONS: "" }, timeout: hangGuardMs, maxBuffer: 64 * 1024,
  });
  assert.match(result.stdout, /SDK boundary checked/);
});
