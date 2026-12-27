import { describe, expect, it } from 'vitest';
import { renderDashboardHtml } from '../src/local-dashboard.js';
import type { SubmitPayload } from '../src/shared.js';

const snapshot: Pick<SubmitPayload,'tools'|'skills'|'agent'|'attributionComplete'> = {
  tools: [{name:'exec',count:7,tokens:120},{name:'mcp__fixture__read',count:3,tokens:60}],
  skills: [{name:'fixture:skill',count:2,tokens:20}],
  agent: {messageCount:8,subagentMessages:2,subagentTokens:30,totalTokens:120},
  attributionComplete: true,
};

describe('offline attribution visibility', () => {
  it('renders collected ordinary tools, MCP tools, skills and recorded subagent usage', () => {
    const html=renderDashboardHtml([],new Date('2026-06-10T12:00:00Z'),undefined,snapshot);
    for(const label of ['tool calls','MCP tools','skills','subagent share','exec','mcp__fixture__read','fixture:skill','25%']) expect(html).toContain(label);
    expect(html).not.toContain('<script src');
  });
  it('differentiates an incomplete empty scan from an observed zero', () => {
    const html=renderDashboardHtml([],new Date(),undefined,{attributionComplete:false});
    expect(html).toContain('Attribution may be incomplete');
    expect(html).toContain('No MCP tool calls recorded');
    expect(html).toContain('No skill usage recorded');
    expect(html).toContain('Not available');
  });
  it('does not present an impossible subagent fraction', () => {
    const html=renderDashboardHtml([],new Date(),undefined,{agent:{messageCount:2,subagentMessages:1,totalTokens:10,subagentTokens:20}});
    expect(html).toContain('Not available');
    expect(html).not.toContain('200%');
  });
  it('treats attribution labels as text', () => {
    const html=renderDashboardHtml([],new Date(),undefined,{tools:[{name:'<tool>',count:1}],skills:[{name:'<skill>',count:1}]});
    expect(html).toContain('&lt;tool&gt;');expect(html).toContain('&lt;skill&gt;');
    expect(html).not.toContain('<tool>');expect(html).not.toContain('<skill>');
  });
});
