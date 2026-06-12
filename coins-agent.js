#!/usr/bin/env node
/**
 * COINS Ticket Creation Agent
 * Conversational CLI wizard that guides users through creating COINS JIRA tickets.
 *
 * Usage:  node coins-agent.js
 * Requires: JIRA_TOKEN env var (or will prompt), Node.js >= 18
 */

const readline = require('readline');
const https = require('https');

// ─── Config ────────────────────────────────────────────────────────────────
const JIRA_BASE = 'jira.tools.sap';
const PROJECT   = 'COINS';

const ISSUE_TYPES = {
  Initiative: { id: '12300' },
  Debt:       { id: '14800' },
};

// Fields common to both issue types
const COMMON_FIELDS = [
  { key: 'summary',          label: 'Summary (ticket title)',     type: 'text',     required: true },
  { key: 'description',      label: 'Description',                type: 'textarea', required: true },
  { key: 'assignee',         label: 'Assignee (I-number)',         type: 'user',     required: false },
  { key: 'topic_expert',     label: 'Topic Expert (I-number)',     type: 'user',     required: true },
  { key: 'dev_assigned_to',  label: 'Dev Assigned To (I-number)', type: 'user',     required: true },
  { key: 'product_owner',    label: 'Product Owner (I-number)',    type: 'user',     required: true },
  { key: 'project_manager',  label: 'Project Manager (I-number)', type: 'user',     required: true },
  { key: 'experts',          label: 'Expert(s) (comma-separated I-numbers)', type: 'users', required: true },
  { key: 'business_impact',  label: 'Business Impact',            type: 'textarea', required: true },
  { key: 'start_date',       label: 'Start Date (YYYY-MM-DD)',     type: 'date',     required: true },
  { key: 'end_date',         label: 'End Date (YYYY-MM-DD)',       type: 'date',     required: true },
];

// Fields specific to Initiative
const INITIATIVE_FIELDS = [
  { key: 'primary_target',   label: 'Primary Target Value (e.g. €100,000)',   type: 'text', required: true },
  { key: 'secondary_target', label: 'Secondary Target Value (e.g. €100,000)', type: 'text', required: true },
];

// Fields specific to Debt
const DEBT_FIELDS = [
  { key: 'deployment_type',  label: 'Deployment Type',     type: 'text', required: true },
  { key: 'expected_effort',  label: 'Expected Effort (e.g. 2w, 3d)', type: 'text', required: true },
];

// ─── JIRA API helpers ───────────────────────────────────────────────────────

function jiraRequest(method, path, body, token) {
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
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function resolveUser(inumber, token) {
  const r = await jiraRequest('GET', `/rest/api/2/user?username=${encodeURIComponent(inumber)}`, null, token);
  if (r.status === 200 && r.body.displayName) return r.body.displayName;
  return null;
}

async function createIssue(payload, token) {
  return jiraRequest('POST', '/rest/api/2/issue', payload, token);
}

// ─── CLI helpers ────────────────────────────────────────────────────────────

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

function ask(prompt, { hidden = false } = {}) {
  return new Promise(resolve => {
    if (hidden) {
      process.stdout.write(prompt);
      process.stdin.setRawMode(true);
      process.stdin.resume();
      let val = '';
      const handler = chunk => {
        const c = chunk.toString();
        if (c === '\r' || c === '\n') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.removeListener('data', handler);
          process.stdout.write('\n');
          resolve(val);
        } else if (c === '') {
          process.exit();
        } else if (c === '') {
          val = val.slice(0, -1);
        } else {
          val += c;
          process.stdout.write('*');
        }
      };
      process.stdin.on('data', handler);
    } else {
      rl.question(prompt, resolve);
    }
  });
}

function print(msg) { process.stdout.write(msg + '\n'); }
function dim(s)     { return `\x1b[2m${s}\x1b[0m`; }
function bold(s)    { return `\x1b[1m${s}\x1b[0m`; }
function green(s)   { return `\x1b[32m${s}\x1b[0m`; }
function yellow(s)  { return `\x1b[33m${s}\x1b[0m`; }
function red(s)     { return `\x1b[31m${s}\x1b[0m`; }
function cyan(s)    { return `\x1b[36m${s}\x1b[0m`; }

function divider() { print(dim('─'.repeat(60))); }

function validateDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s)); }
function validateInumber(s) { return /^[ID]\d{5,7}$/.test(s.trim()); }

async function askField(field, token) {
  while (true) {
    const hint = field.required ? '' : dim(' (optional — press Enter to skip)');
    const raw = await ask(`  ${bold(field.label)}${hint}: `);
    const val = raw.trim();

    if (!val) {
      if (field.required) { print(red('  ✗ This field is required.')); continue; }
      return null;
    }

    if (field.type === 'date') {
      if (!validateDate(val)) { print(red('  ✗ Invalid date. Use YYYY-MM-DD format.')); continue; }
      return val;
    }

    if (field.type === 'user') {
      if (!validateInumber(val)) { print(red('  ✗ Must be a valid I-number (e.g. I053963) or D-number.')); continue; }
      const name = await resolveUser(val, token);
      if (!name) { print(yellow(`  ⚠ Could not resolve ${val} — check I-number. Saving anyway.`)); }
      else        { print(green(`  ✓ Resolved: ${name}`)); }
      return val;
    }

    if (field.type === 'users') {
      const parts = val.split(',').map(s => s.trim()).filter(Boolean);
      const bad = parts.filter(p => !validateInumber(p));
      if (bad.length) { print(red(`  ✗ Invalid I-numbers: ${bad.join(', ')}`)); continue; }
      for (const p of parts) {
        const name = await resolveUser(p, token);
        if (!name) print(yellow(`  ⚠ Could not resolve ${p}`));
        else        print(green(`  ✓ ${p} → ${name}`));
      }
      return parts;
    }

    if (field.type === 'textarea') {
      print(dim('  (Enter a blank line to finish multi-line input, or just press Enter for single-line)'));
      let full = val;
      while (true) {
        const more = await ask('  ... ');
        if (!more.trim()) break;
        full += '\n' + more;
      }
      return full;
    }

    return val;
  }
}

// ─── Build JIRA payload ─────────────────────────────────────────────────────

function buildPayload(issueType, answers) {
  const fields = {
    project:      { key: PROJECT },
    issuetype:    { id: ISSUE_TYPES[issueType].id },
    summary:      answers.summary,
    description:  answers.description,
    customfield_17144: answers.start_date,
    customfield_22460: answers.end_date,
    customfield_22955: answers.business_impact,
    customfield_10251: { name: answers.topic_expert },
    customfield_10850: { name: answers.dev_assigned_to },
    customfield_23240: { name: answers.product_owner },
    customfield_23440: { name: answers.project_manager },
    customfield_10100: answers.experts?.map(e => ({ name: e })),
  };

  if (answers.assignee) fields.assignee = { name: answers.assignee };

  if (issueType === 'Initiative') {
    if (answers.primary_target)   fields.customfield_39941 = answers.primary_target;
    if (answers.secondary_target) fields.customfield_39942 = answers.secondary_target;
  }

  if (issueType === 'Debt') {
    if (answers.deployment_type)  fields.customfield_37740 = { value: answers.deployment_type };
    if (answers.expected_effort)  fields.customfield_22043 = answers.expected_effort;
  }

  // Remove nulls/undefined
  Object.keys(fields).forEach(k => (fields[k] == null) && delete fields[k]);
  return { fields };
}

// ─── Summary review ─────────────────────────────────────────────────────────

function printSummary(issueType, answers) {
  divider();
  print(bold('\n  Ticket Summary — please review before creating:\n'));
  print(`  ${cyan('Issue Type')}:      ${issueType}`);
  print(`  ${cyan('Summary')}:         ${answers.summary}`);
  print(`  ${cyan('Description')}:     ${answers.description.split('\n')[0]}${answers.description.includes('\n') ? ' …' : ''}`);
  print(`  ${cyan('Start Date')}:      ${answers.start_date}`);
  print(`  ${cyan('End Date')}:        ${answers.end_date}`);
  print(`  ${cyan('Assignee')}:        ${answers.assignee || dim('(unset)')}`);
  print(`  ${cyan('Topic Expert')}:    ${answers.topic_expert}`);
  print(`  ${cyan('Dev Assigned To')}: ${answers.dev_assigned_to}`);
  print(`  ${cyan('Product Owner')}:   ${answers.product_owner}`);
  print(`  ${cyan('Project Manager')}: ${answers.project_manager}`);
  print(`  ${cyan('Expert(s)')}:       ${(answers.experts || []).join(', ')}`);
  print(`  ${cyan('Business Impact')}: ${answers.business_impact.split('\n')[0]}${answers.business_impact.includes('\n') ? ' …' : ''}`);
  if (issueType === 'Initiative') {
    print(`  ${cyan('Primary Target')}:  ${answers.primary_target}`);
    print(`  ${cyan('Secondary Target')}: ${answers.secondary_target}`);
  }
  if (issueType === 'Debt') {
    print(`  ${cyan('Deployment Type')}: ${answers.deployment_type}`);
    print(`  ${cyan('Expected Effort')}: ${answers.expected_effort}`);
  }
  print('');
  divider();
}

// ─── Main wizard ─────────────────────────────────────────────────────────────

async function main() {
  print('');
  print(bold('  ╔═══════════════════════════════════════╗'));
  print(bold('  ║   COINS Ticket Creation Agent  🤖     ║'));
  print(bold('  ╚═══════════════════════════════════════╝'));
  print('');
  print(dim('  This wizard guides you through creating a COINS JIRA ticket.'));
  print(dim('  All required fields are validated before submission.'));
  print('');

  // ── Auth
  let token = process.env.JIRA_TOKEN;
  if (!token) {
    print(yellow('  ⚠ JIRA_TOKEN env var not set.'));
    token = await ask('  Enter your JIRA Personal Access Token: ', { hidden: true });
    if (!token.trim()) { print(red('  No token provided. Exiting.')); process.exit(1); }
    token = token.trim();
  } else {
    print(green('  ✓ Using JIRA_TOKEN from environment.'));
  }

  // ── Issue type selection
  divider();
  print(bold('\n  Step 1 of 3: Issue Type\n'));
  print('  Which issue type do you want to create?\n');
  print('    1) Initiative — a cost-saving initiative or project');
  print('    2) Debt       — a technical debt item\n');

  let issueType;
  while (true) {
    const choice = (await ask('  Enter 1 or 2: ')).trim();
    if (choice === '1') { issueType = 'Initiative'; break; }
    if (choice === '2') { issueType = 'Debt'; break; }
    print(red('  ✗ Please enter 1 or 2.'));
  }
  print(green(`\n  ✓ Creating a ${issueType} ticket.\n`));

  // ── Collect fields
  divider();
  print(bold('\n  Step 2 of 3: Fill in the fields\n'));
  print(dim('  Required fields are marked. For user fields, enter the I-number (e.g. I053963).\n'));

  const answers = {};
  const typeFields = issueType === 'Initiative' ? INITIATIVE_FIELDS : DEBT_FIELDS;
  const allFields  = [...COMMON_FIELDS, ...typeFields];

  for (const field of allFields) {
    answers[field.key] = await askField(field, token);
    print('');
  }

  // ── Review & confirm
  divider();
  print(bold('\n  Step 3 of 3: Review & Submit\n'));
  printSummary(issueType, answers);

  while (true) {
    const confirm = (await ask(bold('  Create this ticket? (y/n/edit): '))).trim().toLowerCase();
    if (confirm === 'n') {
      print(yellow('\n  Ticket creation cancelled.\n'));
      rl.close();
      process.exit(0);
    }
    if (confirm === 'edit') {
      print(yellow('\n  Which field would you like to edit?'));
      allFields.forEach((f, i) => print(`    ${i + 1}) ${f.label}`));
      const idx = parseInt(await ask('  Enter field number: '), 10) - 1;
      if (isNaN(idx) || idx < 0 || idx >= allFields.length) {
        print(red('  ✗ Invalid selection.')); continue;
      }
      const field = allFields[idx];
      answers[field.key] = await askField(field, token);
      print('');
      printSummary(issueType, answers);
      continue;
    }
    if (confirm === 'y') break;
    print(red('  ✗ Please enter y, n, or edit.'));
  }

  // ── Submit
  print(dim('\n  Submitting to JIRA…'));
  const payload = buildPayload(issueType, answers);

  const result = await createIssue(payload, token);

  if (result.status === 201 && result.body.key) {
    print('');
    print(green(`  ✅ Ticket created successfully!`));
    print(bold(`\n  🔗 https://jira.tools.sap/browse/${result.body.key}\n`));
  } else {
    print('');
    print(red('  ✗ Failed to create ticket.'));
    print(red(`  Status: ${result.status}`));
    const errors = result.body?.errors || result.body?.errorMessages || result.body;
    print(red(`  Details: ${JSON.stringify(errors, null, 2)}`));
    print('');
    print(dim('  Payload sent:'));
    print(dim(JSON.stringify(payload, null, 2)));
  }

  rl.close();
}

main().catch(err => {
  console.error(red(`\n  Fatal error: ${err.message}\n`));
  process.exit(1);
});
