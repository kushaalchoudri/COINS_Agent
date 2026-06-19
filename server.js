import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import https from 'https';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(express.static(__dirname));

const JIRA_BASE = 'jira.tools.sap';
const PROJECT   = 'COINS';

// Auto-filled hidden fields (jira-admin as per the spec)
const JIRA_ADMIN      = 'jira-admin';
const JIRA_ADMIN_LIST = [JIRA_ADMIN];

// ─── System prompt ────────────────────────────────────────────────────────────
const SYSTEM_PROMPT = `You are a COINS JIRA ticket creation assistant. You have ONE job: collect ticket fields and submit them.

STRICT RULES:
- Only help with creating COINS JIRA tickets. Nothing else.
- If asked anything unrelated, respond: "I can only help you create COINS JIRA tickets. Would you like to create one?"
- Never ask for file paths, code, or anything outside ticket fields.

The user has already selected the ticket type via a button click — it will be passed as the first message.

FIELD DEFINITIONS by ticket type:

For COST SAVINGS (Initiative):
  1. Cost Increase Summary — short title describing the saving
  2. Classification — dropdown: Infrastructure | Software | Contractors
  3. Cost Category — dropdown: Cost of Cloud (CoC) | Cost of R&D (CoR&D) | Cost of Sales (CoS)
  4. Cost Start Date — YYYY-MM-DD
  5. Cost End Date — YYYY-MM-DD
  6. Business Justification & Impact — detailed description and business impact
  7. Total Costs in Euros — numeric amount (e.g. 50000)
  8. Primary Contact — I-number of topic expert (e.g. I053963)
  9. Secondary Contact — I-number of dev assigned to
  10. Product Manager — I-number of product owner

For COST INCREASE (Debt):
  1. Cost Increase Summary — short title describing the increase
  2. Classification — dropdown: Infrastructure | Software | Contractors
  3. Cost Category — dropdown: Cost of Cloud (CoC) | Cost of R&D (CoR&D) | Cost of Sales (CoS)
  4. Cost Start Date — YYYY-MM-DD
  5. Cost End Date — YYYY-MM-DD
  6. Business Justification & Impact — detailed description and business impact
  7. Total Costs in Euros — numeric amount (e.g. 50000)
  8. Primary Contact — I-number of topic expert (e.g. I053963)
  9. Secondary Contact — I-number of dev assigned to
  10. Product Manager — I-number of product owner

ASK FOR ONE FIELD AT A TIME. After each answer move to the next field.
For dropdown fields, always show the options clearly as a numbered list.
For I-number fields, remind the user of the format (e.g. I053963).
For date fields, remind the user of the format (YYYY-MM-DD).

When all 10 fields are collected, show a clean summary table and ask: "Shall I create this ticket now?"

When the user confirms (yes/sure/create/go ahead), emit ONLY this block:
<CREATE_TICKET>
{
  "issueType": "Initiative" or "Debt",
  "summary": "...",
  "classification": "Infrastructure" or "Software" or "Contractors",
  "costCategory": "Cost of Cloud (CoC)" or "Cost of R&D (CoR&D)" or "Cost of Sales (CoS)",
  "startDate": "YYYY-MM-DD",
  "endDate": "YYYY-MM-DD",
  "businessJustification": "...",
  "totalCostsEuros": 50000,
  "primaryContact": "I-number",
  "secondaryContact": "I-number",
  "productManager": "I-number"
}
</CREATE_TICKET>`;

// ─── JIRA helpers ─────────────────────────────────────────────────────────────
function jiraRequest(method, path, body, token, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const options = {
      hostname: JIRA_BASE,
      path,
      method,
      headers: {
        'Content-Type':  'application/json',
        'Accept':        'application/json',
        'Authorization': `Bearer ${token}`,
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    };
    const req = https.request(options, res => {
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

async function resolveUser(inumber, token) {
  try {
    const r = await jiraRequest('GET', `/rest/api/2/user?username=${encodeURIComponent(inumber)}`, null, token);
    if (r.status === 200 && r.body?.displayName) return r.body.displayName;
  } catch { /* ignore */ }
  return null;
}

function buildJiraPayload(data) {
  // Issue type mapping: Cost Savings → Initiative (12300), Cost Increase → Debt (14800)
  const ISSUE_TYPE_IDS = { Initiative: '12300', Debt: '14800' };

  const fields = {
    project:   { key: PROJECT },
    issuetype: { id: ISSUE_TYPE_IDS[data.issueType] },

    // Cost Details
    summary:           data.summary,                          // Summary
    customfield_25741: { value: data.classification },        // Type (Classification)
    customfield_37740: { value: data.costCategory },          // Deployment Type (Cost Category)
    customfield_17144: data.startDate,                        // Start Date
    customfield_22460: data.endDate,                          // End Date
    description:       data.businessJustification,            // Description (Business Justification)
    customfield_22043: String(data.totalCostsEuros ?? ''),    // Expected Effort field → Total Costs in Euros

    // People
    customfield_10251: { name: data.primaryContact },         // Topic Expert → Primary Contact
    customfield_10850: { name: data.secondaryContact },       // Dev Assigned To → Secondary Contact
    customfield_23240: { name: data.productManager },         // Product Owner → Product Manager

    // Hidden / auto-filled (jira-admin as per spec)
    customfield_23440: { name: JIRA_ADMIN },                  // Project Manager — Do Not Show
    customfield_10100: JIRA_ADMIN_LIST.map(e => ({ name: e })), // Expert(s) — Do Not Show
  };

  Object.keys(fields).forEach(k => (fields[k] == null || fields[k] === '') && delete fields[k]);
  return { fields };
}

// ─── Retry helper ─────────────────────────────────────────────────────────────
async function jiraRequestWithRetry(method, path, body, token, maxRetries = 4) {
  let delay = 2000;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const result = await jiraRequest(method, path, body, token);
    if (result.status !== 429) return result;
    if (attempt < maxRetries) {
      await new Promise(r => setTimeout(r, delay));
      delay *= 2;
    }
  }
  return { status: 429, body: { message: 'Rate limit exceeded after retries. Please wait a moment and try again.' } };
}

// ─── Chat endpoint (streaming SSE) ───────────────────────────────────────────
app.post('/api/chat', async (req, res) => {
  const { messages, jiraToken } = req.body;
  if (!jiraToken) return res.status(400).json({ error: 'JIRA token required' });

  const anthropic = new Anthropic({
    apiKey:  process.env.ANTHROPIC_API_KEY || 'dummy',
    baseURL: process.env.ANTHROPIC_BASE_URL || 'http://localhost:6655',
  });

  res.setHeader('Content-Type',  'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection',    'keep-alive');
  res.flushHeaders();

  const send = data => res.write(`data: ${JSON.stringify(data)}\n\n`);

  try {
    let fullText = '';

    const stream = anthropic.messages.stream({
      model:      'claude-sonnet-4-6',
      max_tokens: 4096,
      system:     SYSTEM_PROMPT,
      messages,
    });

    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        fullText += event.delta.text;
        send({ type: 'delta', text: event.delta.text });
      }
    }

    const ticketMatch = fullText.match(/<CREATE_TICKET>([\s\S]*?)<\/CREATE_TICKET>/);
    if (ticketMatch) {
      try {
        const ticketData = JSON.parse(ticketMatch[1].trim());
        send({ type: 'status', text: '⏳ Creating your JIRA ticket...' });

        const payload = buildJiraPayload(ticketData);
        const result  = await jiraRequestWithRetry('POST', '/rest/api/2/issue', payload, jiraToken);

        if (result.status === 201 && result.body?.key) {
          send({
            type:    'ticket_created',
            key:     result.body.key,
            url:     `https://${JIRA_BASE}/browse/${result.body.key}`,
            summary: ticketData.summary,
          });
        } else {
          const errors = result.body?.errors || result.body?.errorMessages || result.body;
          send({ type: 'ticket_error', error: JSON.stringify(errors) });
        }
      } catch (e) {
        send({ type: 'ticket_error', error: e.message });
      }
    }

    send({ type: 'done' });
    res.end();
  } catch (err) {
    send({ type: 'error', error: err.message });
    res.end();
  }
});

// ─── Token validation ─────────────────────────────────────────────────────────
app.post('/api/validate-token', async (req, res) => {
  const { jiraToken } = req.body;
  if (!jiraToken) return res.json({ valid: false, reason: 'No token provided.' });
  // Always let the user in — token is verified implicitly on first JIRA call.
  // The /myself endpoint is too aggressively rate-limited on this instance.
  return res.json({ valid: true, displayName: 'JIRA User' });
});

// ─── User resolver ────────────────────────────────────────────────────────────
app.post('/api/resolve-user', async (req, res) => {
  const { inumber, jiraToken } = req.body;
  const name = await resolveUser(inumber, jiraToken);
  res.json({ name });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`COINS Agent running → http://localhost:${PORT}`));
