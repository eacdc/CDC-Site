/**
 * Local-only trial of the CDC AI Agent: its API and its screens on one address,
 * with nothing real behind it. The database is a throwaway one in memory,
 * empty again at every start, and .env is not read.
 *
 *   node scripts/agent-dev-server.js      → http://localhost:3001
 *
 * People to sign in as (made up; they exist only in this throwaway database):
 *
 *   Super admin   90000 00001   PIN 482915
 *   User          90000 00002   PIN 571306   Kolkata, some tools
 *   New viewer    90000 00003   PIN 639472   has to choose a PIN first
 *
 * Answers come from a stand-in for Claude that repeats the question, costs
 * nothing and sends nothing out. To hear the real one, pass a key yourself:
 *
 *   AGENT_REAL_CLAUDE=1 ANTHROPIC_API_KEY=… node scripts/agent-dev-server.js
 */

import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import express from 'express';
import { MongoMemoryServer } from 'mongodb-memory-server-core';

const mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 120000 } });
process.env.MONGODB_URI_AGENT = mongo.getUri();
process.env.AGENT_DB_NAME = 'cdc-agent-dev';
process.env.JWT_SECRET = randomBytes(32).toString('hex');

const db = await import('../src/agent/db.js');
const { hashPin } = await import('../src/agent/auth.js');
const { default: routes } = await import('../src/agent/routes.js');

await db.ready();
const person = async (name, mobile, pin, rest) => db.User.create({ name, mobile, pinHash: await hashPin(pin), mustChangePin: false, ...rest });
await person('Test Super Admin', '9000000001', '482915', { role: 'super' });
await person('Test User', '9000000002', '571306', {
	role: 'user', plants: ['KOL'],
	tools: [{ tool: 'inventory-summary', level: 'view' }, { tool: 'pending-po', level: 'change' }, { tool: 'maintenance', level: 'view' }],
});
await person('Test New Viewer', '9000000003', '639472', { role: 'viewer', plants: ['AHM'], tools: [{ tool: 'qc', level: 'view' }], mustChangePin: true });

if (process.env.AGENT_REAL_CLAUDE !== '1') {
	const { setClaudeClientForTests } = await import('../src/lib/claude.js');
	setClaudeClientForTests(standIn());
}

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use('/api/agent', routes);
app.use(express.static(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'CDC Agent')));
const port = Number(process.env.PORT) || 3001;
app.listen(port, '127.0.0.1', () => console.log(`CDC AI Agent trial on http://localhost:${port} (${process.env.AGENT_REAL_CLAUDE === '1' ? 'real Claude' : 'stand-in for Claude'})`));

/** Enough of the SDK client for agent.js: streams a made-up reply, and uses list_my_tools when asked about tools. */
function standIn() {
	const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
	const reply = (messages) => {
		const last = messages.at(-1).content;
		const result = last.find((b) => b.type === 'tool_result');
		if (result) {
			const { tools } = JSON.parse(result.content);
			return { text: `You have **${tools.length} tools**:\n\n| Tool | Access |\n|---|---|\n${tools.map((t) => `| ${t.link ? `[${t.name}](${t.link})` : t.name} | ${t.access} |`).join('\n')}` };
		}
		const question = last.at(-1).text;
		if (/fail/i.test(question)) throw new Error('made-up failure');
		if (/tools?\b/i.test(question)) return { call: 'list_my_tools' };
		return { text: `This is the **stand-in**, not the real AI. You asked:\n\n- ${question}\n\nReal answers come once the agent is connected.` };
	};
	const stream = ({ model, messages }) => {
		const listeners = [];
		return {
			on(event, fn) { if (event === 'text') listeners.push(fn); return this; },
			async finalMessage() {
				await wait(500);
				const { text, call } = reply(messages);
				const usage = { input_tokens: 900, output_tokens: 120 };
				if (call) return { model, usage, stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `toolu_${randomBytes(6).toString('hex')}`, name: call, input: {} }] };
				for (const part of text.match(/\S+\s*/g)) {
					listeners.forEach((fn) => fn(part));
					await wait(30);
				}
				return { model, usage, stop_reason: 'end_turn', content: [{ type: 'text', text }] };
			},
		};
	};
	return { messages: { stream }, beta: { messages: { stream } } };
}
