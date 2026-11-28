#!/usr/bin/env bun
// Scripted ACP client of the real MAS stdio MCP server. No model or credentials.
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

type StdioServer = { name: string; command: string; args: string[]; env: { name: string; value: string }[] };
const sessionId = 'genesis-smoke-session';
const send = (message: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
let space: StdioServer | undefined;

async function callKb({ command, args, env }: StdioServer) {
	const child = Bun.spawn([command, ...args], {
		stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
		env: { ...process.env, ...Object.fromEntries(env.map(({ name, value }) => [name, value])) },
	});
	const write = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
	const calls = [
		['kb-home', {}], ['kb-get', { slug: 'runbook' }],
		['kb-search', { query: 'smoke marker' }], ['kb-get', { slug: 'missing' }],
	] as const;
	const results: unknown[] = [];
	const output = createInterface({ input: Readable.from(child.stdout), crlfDelay: Infinity });
	const timeout = setTimeout(() => child.kill('SIGKILL'), 15_000);
	try {
		write({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'genesis-smoke', version: '1' } } });
		for await (const line of output) {
			const reply = JSON.parse(line);
			if (reply.id === undefined) continue;
			if (reply.error || reply.result?.isError) throw new Error(`MCP failed: ${line}`);
			if (reply.id === 1) write({ method: 'notifications/initialized' });
			else results.push(JSON.parse(reply.result.content[0].text));
			const call = calls[results.length];
			if (!call) return results;
			write({ id: results.length + 2, method: 'tools/call', params: { name: call[0], arguments: call[1] } });
		}
		throw new Error('MCP disconnected before all KB reads completed');
	} finally {
		output.close();
		child.kill();
		await child.exited;
		clearTimeout(timeout);
	}
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) continue;
	try {
		let result: object = {};
		switch (method) {
		case 'initialize': result = { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true } }; break;
		case 'session/new':
		case 'session/load':
			space = params.mcpServers.find(({ name }: StdioServer) => name === 'space');
			result = { sessionId };
			break;
		case 'session/set_mode': {
			const profile = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}').agent?.[params.modeId];
			if (params.modeId !== 'space-manager' || !['kb-home', 'kb-get', 'kb-search'].every(tool => profile?.permission?.[`space_${tool}`] === 'allow')) {
				throw new Error('Missing manager KB permissions');
			}
			break;
		}
		case 'session/prompt': {
			if (!space) throw new Error('MAS did not attach the space MCP server');
			const text = JSON.stringify(await callKb(space));
			send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
			result = { stopReason: 'end_turn' };
			break;
		}
		}
		send({ id, result });
	} catch (error) {
		send({ id, error: { code: -32603, message: String(error) } });
	}
}
