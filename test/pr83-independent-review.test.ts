import { describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attributedCodexToolName, collectAttribution, parseClaudeAttrFile, parseCodexAttrFile } from '../src/attribution.js';
import { nativeCachePath, readFilesWithCache } from '../src/native/file-cache.js';

describe('PR 83 independent review', () => {
  it('preserves valid namespace and prevents synthetic malformed name from becoming an MCP label', () => {
    expect(attributedCodexToolName('read','mcp__fixture')).toBe('mcp__fixture__read');
    expect(attributedCodexToolName('read','mcp__bad/path')).toBe('read');
    expect(attributedCodexToolName('read','mcp__' + 'a'.repeat(125))).toBe('read');
  });
  it('retains Claude v2 cache while rebuilding only the changed Codex cache', async () => {
    const root = await mkdtemp(join(tmpdir(),'wbm-review83-'));
    try {
      const claude = join(root,'claude'), codex = join(root,'codex');
      await mkdir(join(claude,'projects','fixture'),{recursive:true}); await mkdir(join(codex,'sessions'),{recursive:true});
      const env = {CLAUDE_CONFIG_DIR:claude,CODEX_HOME:codex,WHOBURNEDMORE_CONFIG_DIR:join(root,'cache')};
      const c = join(claude,'projects','fixture','one.jsonl'), d=join(codex,'sessions','one.jsonl');
      await writeFile(c,JSON.stringify({type:'assistant',sessionId:'synthetic',message:{role:'assistant',usage:{input_tokens:10,output_tokens:20},content:[{type:'tool_use',name:'Read'}]}})+'\n');
      await writeFile(d,[{type:'response_item',payload:{type:'function_call',namespace:'mcp__fixture',name:'read'}},{type:'event_msg',payload:{type:'token_count',info:{last_token_usage:{total_tokens:40}}}}].map(x=>JSON.stringify(x)).join('\n')+'\n');
      const cc=nativeCachePath('attribution-claude',env), dc=nativeCachePath('attribution-codex',env);
      await readFilesWithCache({files:[c],cachePath:cc,version:2,parseFile:parseClaudeAttrFile,deadline:Date.now()+5000});
      await readFilesWithCache({files:[d],cachePath:dc,version:2,parseFile: (text) => parseCodexAttrFile(text).map(agg => ({...agg, tools: agg.tools.map(([,count,errors,tokens]) => ['read',count,errors,tokens])})),deadline:Date.now()+5000});
      const prior=JSON.parse(await readFile(cc,'utf8'));
      const r=await collectAttribution(env,{budgetMs:5000});
      expect(r.complete).toBe(true);expect(r.tools.map(t=>t.count).reduce((a,b)=>a+b,0)).toBe(2);
      expect(r.agent.totalTokens).toBe(70);
      expect(r.tools.map(t=>t.name).sort()).toEqual(['Read','mcp__fixture__read']);
      expect(JSON.parse(await readFile(cc,'utf8'))).toEqual(prior);
      expect(JSON.parse(await readFile(dc,'utf8')).v).toBe(3);
    } finally {await rm(root,{recursive:true,force:true});}
  });
});
