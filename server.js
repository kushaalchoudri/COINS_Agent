import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import https from 'https';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(express.static(__dirname));

const JIRA_BASE  = 'jira.tools.sap';
const PROJECT    = 'COINS';
const JIRA_ADMIN = 'jira-admin';
const DEBT_TYPE  = '14800';

// ─── JIRA REST helpers ────────────────────────────────────────────────────────
function jiraRequest(method, path, body, token, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request({
      hostname: JIRA_BASE, path, method,
      headers: {
        'Content-Type': 'application/json', 'Accept': 'application/json',
        'Authorization': `Bearer ${token}`,
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    }, res => {
      let raw = '';
      res.on('data', c => raw += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); }
        catch { resolve({ status: res.statusCode, body: raw }); }
      });
    });
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('JIRA request timed out.')); });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// ─── User identity (decoded from XSUAA JWT forwarded by approuter) ────────────
function decodeJwtPayload(req) {
  try {
    const auth = req.headers['authorization'] || '';
    if (!auth.startsWith('Bearer ')) return null;
    const payload = auth.slice(7).split('.')[1];
    if (!payload) return null;
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch { return null; }
}

function getUser(req) {
  const jwt = decodeJwtPayload(req);
  if (jwt) {
    if (jwt.given_name && jwt.family_name) return `${jwt.given_name} ${jwt.family_name}`;
    if (jwt.user_name) return jwt.user_name;
  }
  return req.headers['x-approuter-user-name'] || req.headers['x-user-name'] || 'unknown';
}

function getUserId(req) {
  const jwt = decodeJwtPayload(req);
  if (jwt) {
    if (jwt.user_uuid) return jwt.user_uuid;
    if (jwt.user_name) return jwt.user_name;
  }
  return req.headers['x-approuter-user-id'] || req.headers['x-user-id'] || getUser(req);
}

// Service account PAT for JIRA API calls
function getJiraToken() { return process.env.JIRA_TOKEN || ''; }

// ─── Build JIRA issue payload ─────────────────────────────────────────────────
function buildIssueFields({ title, costType, cost, form, reporterINumber }) {
  const fields = {
    project:           { key: PROJECT },
    issuetype:         { id: DEBT_TYPE },
    summary:           `${title} - ${costType} Cost`,
    description:       `${form.summary}\n\nBusiness Justification:\n${form.businessJustification}`,
    customfield_37740: { value: form.costClassification },
    customfield_17144: form.startDate,
    customfield_22460: form.endDate,
    customfield_22955: form.impact,
    customfield_10251: { name: form.primaryContact },
    customfield_10850: { name: form.secondaryContact },
    customfield_23240: { name: form.productManager },
    customfield_23440: { name: JIRA_ADMIN },
    customfield_10100: [{ name: JIRA_ADMIN }],
    customfield_25741: { value: costType },
    customfield_22043: String(cost),
  };
  if (reporterINumber && reporterINumber !== 'unknown') fields.reporter = { name: reporterINumber };
  Object.keys(fields).forEach(k => (fields[k] == null || fields[k] === '') && delete fields[k]);
  return fields;
}

// ─── Routes ───────────────────────────────────────────────────────────────────
app.get('/api/status', (req, res) => res.json({ ready: !!getJiraToken() }));
app.get('/api/me',     (req, res) => res.json({ name: getUser(req), userId: getUserId(req) }));

// ─── AI summary generation ────────────────────────────────────────────────────
app.post('/api/generate-summary', async (req, res) => {
  const { title } = req.body;
  if (!title) return res.status(400).json({ error: 'title required' });
  const baseURL = process.env.ANTHROPIC_BASE_URL;
  const apiKey  = process.env.ANTHROPIC_API_KEY;
  if ((!baseURL || baseURL.includes('localhost')) && !apiKey) {
    return res.status(503).json({ error: 'AI generation not configured.' });
  }
  const opts = { apiKey: apiKey || 'dummy' };
  if (baseURL && !baseURL.includes('localhost')) opts.baseURL = baseURL;
  try {
    const msg = await new Anthropic(opts).messages.create({
      model: 'claude-sonnet-4-6', max_tokens: 300,
      messages: [{ role: 'user', content: `Write a concise 2–3 sentence description of what is leading to a cost increase for the following initiative. Be specific, professional. No bullet points.\n\nTitle: "${title}"` }],
    });
    res.json({ summary: msg.content.find(b => b.type === 'text')?.text?.trim() || '' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Create tickets ───────────────────────────────────────────────────────────
app.post('/api/create-tickets', async (req, res) => {
  const { form } = req.body;
  const token = getJiraToken();
  if (!token) return res.status(500).json({ error: 'JIRA_TOKEN not configured.' });

  const costTypes = [];
  if (form.infraChecked      && form.infraCost      > 0) costTypes.push({ type: 'Infrastructure', cost: form.infraCost });
  if (form.softwareChecked   && form.softwareCost   > 0) costTypes.push({ type: 'Software',       cost: form.softwareCost });
  if (form.contractorChecked && form.contractorCost > 0) costTypes.push({ type: 'Contractors',    cost: form.contractorCost });
  if (!costTypes.length) return res.status(400).json({ error: 'No cost types selected.' });

  const reporterINumber = getUserId(req);
  const results = [];
  for (let i = 0; i < costTypes.length; i++) {
    const { type, cost } = costTypes[i];
    if (i > 0) await new Promise(r => setTimeout(r, 1000));
    try {
      const r = await jiraRequest('POST', '/rest/api/2/issue', { fields: buildIssueFields({ title: form.title, costType: type, cost, form, reporterINumber }) }, token);
      if (r.status === 201 && r.body?.key) {
        results.push({ ok: true, key: r.body.key, url: `https://${JIRA_BASE}/browse/${r.body.key}`, summary: `${form.title} - ${type} Cost` });
      } else if (r.status === 429) {
        results.push({ ok: false, summary: `${form.title} - ${type} Cost`, error: 'JIRA rate limit hit. Please wait a few minutes and try again.' });
        break;
      } else if (r.status === 401) {
        results.push({ ok: false, summary: `${form.title} - ${type} Cost`, error: 'JIRA token expired. Please update JIRA_TOKEN.' });
        break;
      } else {
        const err = r.body?.errors || r.body?.errorMessages || r.body?.message || JSON.stringify(r.body);
        results.push({ ok: false, summary: `${form.title} - ${type} Cost`, error: typeof err === 'object' ? JSON.stringify(err) : err });
      }
    } catch (e) { results.push({ ok: false, summary: `${form.title} - ${type} Cost`, error: e.message }); }
  }
  res.json({ results });
});

// ─── Dashboard: fetch Debt tickets not In Execution ───────────────────────────
app.get('/api/dashboard', async (req, res) => {
  const token = getJiraToken();
  if (!token) return res.status(500).json({ error: 'JIRA_TOKEN not configured.' });

  const jql = encodeURIComponent('project = COINS AND issuetype = Debt ORDER BY created DESC');
  const fields = 'summary,status,created,description,comment,customfield_22043,customfield_10251';
  try {
    const r = await jiraRequest('GET', `/rest/api/2/search?jql=${jql}&fields=${fields}&maxResults=50`, null, token, 25000);
    if (r.status === 429) return res.status(429).json({ error: 'JIRA rate limit hit. Please wait a few minutes and click Refresh.' });
    if (r.status === 401) return res.status(401).json({ error: 'JIRA token expired. Run: cf set-env coins-agent-api JIRA_TOKEN <new-token> && cf restart coins-agent-api' });
    if (r.status !== 200) return res.status(r.status).json({ error: r.body?.errorMessages?.[0] || `JIRA returned ${r.status}` });

    const tickets = (r.body.issues || [])
      .filter(i => (i.fields?.status?.name || '') !== 'In Execution')
      .map(i => ({
        key:          i.key,
        summary:      i.fields.summary,
        status:       i.fields.status?.name || 'Unknown',
        created:      i.fields.created,
        description:  i.fields.description || '',
        totalCost:    i.fields.customfield_22043 || null,
        primaryContact: i.fields.customfield_10251?.name || null,
        comments:     (i.fields.comment?.comments || []).map(c => ({
          author:  c.author?.displayName || c.author?.name || 'Unknown',
          body:    c.body,
          created: c.created,
        })),
      }));
    res.json({ tickets });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Dashboard: AI analysis ───────────────────────────────────────────────────
app.post('/api/dashboard/analyse', async (req, res) => {
  const { tickets } = req.body;
  if (!tickets?.length) return res.json({ insights: [] });
  const baseURL = process.env.ANTHROPIC_BASE_URL;
  const apiKey  = process.env.ANTHROPIC_API_KEY;
  if ((!baseURL || baseURL.includes('localhost')) && !apiKey) return res.status(503).json({ error: 'AI not configured.' });
  const opts = { apiKey: apiKey || 'dummy' };
  if (baseURL && !baseURL.includes('localhost')) opts.baseURL = baseURL;

  const prompt = `You are a FinOps manager reviewing COINS cost increase tickets. For each ticket, provide:
1. A 1–2 sentence actionable insight
2. A professional follow-up comment to post (max 2 sentences)
3. A suggested status transition (exact JIRA name: "In Execution", "FinOps Analysis", "Architect Review", "Program Management Review and Planning", or null)

Return ONLY a JSON array, no markdown:
[{"key":"COINS-XXX","insight":"...","suggestedComment":"...","suggestedStatus":null,"suggestedStatusLabel":null}]

Tickets:
${tickets.map(t => `---\nTicket: ${t.key}\nSummary: ${t.summary}\nStatus: ${t.status}\nCost: ${t.totalCost || 'unspecified'}\nDescription: ${t.description?.slice(0,300)}\nComments:\n${t.comments.map(c => `[${c.created?.slice(0,10)} by ${c.author}]: ${c.body}`).join('\n') || 'none'}`).join('\n')}`;

  try {
    const msg = await new Anthropic(opts).messages.create({ model: 'claude-sonnet-4-6', max_tokens: 4000, messages: [{ role: 'user', content: prompt }] });
    const text = msg.content.find(b => b.type === 'text')?.text || '[]';
    res.json({ insights: JSON.parse(text.replace(/```json\n?|\n?```/g, '').trim()) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Dashboard: execute action ────────────────────────────────────────────────
app.post('/api/dashboard/action', async (req, res) => {
  const { key, actionType, value } = req.body;
  const token = getJiraToken();
  if (!token) return res.status(500).json({ error: 'JIRA_TOKEN not configured.' });
  if (!key || !actionType || !value) return res.status(400).json({ error: 'key, actionType and value required.' });

  try {
    if (actionType === 'comment') {
      const r = await jiraRequest('POST', `/rest/api/2/issue/${key}/comment`, { body: value }, token);
      return r.status === 201 ? res.json({ ok: true }) : res.status(r.status).json({ error: r.body?.errorMessages?.[0] || `JIRA returned ${r.status}` });
    }
    if (actionType === 'transition') {
      const tr = await jiraRequest('GET', `/rest/api/2/issue/${key}/transitions`, null, token);
      if (tr.status !== 200) return res.status(tr.status).json({ error: 'Could not fetch transitions.' });
      const match = (tr.body.transitions || []).find(t => t.name.toLowerCase() === value.toLowerCase() || t.to?.name?.toLowerCase() === value.toLowerCase());
      if (!match) return res.status(400).json({ error: `Transition "${value}" not found. Available: ${(tr.body.transitions || []).map(t => t.name).join(', ')}` });
      const r = await jiraRequest('POST', `/rest/api/2/issue/${key}/transitions`, { transition: { id: match.id } }, token);
      return r.status === 204 ? res.json({ ok: true }) : res.status(r.status).json({ error: r.body?.errorMessages?.[0] || `JIRA returned ${r.status}` });
    }
    res.status(400).json({ error: `Unknown actionType: ${actionType}` });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`COINS Agent running → http://localhost:${PORT}`));
