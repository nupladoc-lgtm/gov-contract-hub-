require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'opportunities.json');

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(DATA_FILE)) {
  fs.writeFileSync(DATA_FILE, JSON.stringify([], null, 2), 'utf8');
}

function readDB() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function writeDB(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function formatEasternTime(dateStr) {
  if (!dateStr) return 'Not Disclosed';
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return `${dateStr} (Original format)`;
  const et = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: 'short', day: '2-digit',
    hour: '2-digit', minute: '2-digit', timeZoneName: 'short'
  }).format(d);
  return `${et} | Original: ${dateStr}`;
}

app.get('/api/status', (req, res) => {
  res.json({
    samConfigured: Boolean(process.env.SAM_API_KEY && !process.env.SAM_API_KEY.includes('your_')),
    mapsConfigured: Boolean(process.env.GOOGLE_MAPS_API_KEY && !process.env.GOOGLE_MAPS_API_KEY.includes('your_')),
    aiConfigured: Boolean(process.env.AI_API_KEY && !process.env.AI_API_KEY.includes('your_')),
    serverTimeET: formatEasternTime(new Date().toISOString())
  });
});

app.get('/api/opportunities', (req, res) => {
  res.json(readDB());
});

app.post('/api/opportunities', (req, res) => {
  const opp = req.body;
  if (!opp || !opp.id) {
    return res.status(400).json({ error: 'Opportunity id is required.' });
  }
  const db = readDB();
  const idx = db.findIndex(item => item.id === opp.id);
  opp.updatedAt = new Date().toISOString();
  if (idx >= 0) {
    db[idx] = { ...db[idx], ...opp };
  } else {
    db.unshift({
      ...opp,
      createdAt: opp.updatedAt,
      subcontractors: opp.subcontractors || [],
      history: opp.history || []
    });
  }
  writeDB(db);
  res.json({ ok: true, opportunity: idx >= 0 ? db[idx] : db[0] });
});

app.delete('/api/opportunities/:id', (req, res) => {
  const db = readDB().filter(item => item.id !== req.params.id);
  writeDB(db);
  res.json({ ok: true });
});

app.post('/api/sam/search', async (req, res) => {
  const apiKey = process.env.SAM_API_KEY;
  if (!apiKey || apiKey.includes('your_')) {
    return res.status(400).json({
      error: 'SAM_API_KEY is not configured on the server (.env file).'
    });
  }
  const { naics = '', limit = 10 } = req.body;
  const now = new Date();
  const past = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const fmt = d =>
    `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}/${d.getFullYear()}`;

  const params = new URLSearchParams({
    api_key: apiKey,
    postedFrom: fmt(past),
    postedTo: fmt(now),
    limit: String(Math.min(Number(limit) || 10, 25))
  });
  if (naics.trim()) params.append('ncode', naics.trim());

  try {
    const response = await fetch(`https://api.sam.gov/opportunities/v2/search?${params.toString()}`);
    if (!response.ok) {
      const txt = await response.text();
      return res.status(response.status).json({ error: `SAM.gov API error: ${txt}` });
    }
    const data = await response.json();
    const mapped = (data.opportunitiesData || []).map(o => ({
      id: o.noticeId || o.solicitationNumber || `SAM-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      tracker: {
        opportunityName: o.title || 'Untitled Opportunity',
        contractNumber: o.solicitationNumber || 'Not Disclosed',
        agency: o.fullParentPathName || o.department || 'Not Disclosed',
        platform: 'SAM.gov',
        periodOfPerformance: 'Verify in solicitation documents',
        location: [o.placeOfPerformance?.city?.name, o.placeOfPerformance?.state?.code].filter(Boolean).join(', ') || 'Not Disclosed',
        contractType: o.typeOfSetAsideDescription || o.type || 'Not Disclosed',
        contractValue: 'Not Disclosed (TBD)',
        postDate: formatEasternTime(o.postedDate),
        submissionDate: formatEasternTime(o.responseDeadLine),
        poc: o.pointOfContact?.[0] ? `${o.pointOfContact[0].fullName || ''} (${o.pointOfContact[0].email || 'No email'})` : 'Not Disclosed',
        siteVisit: 'Verify in solicitation documents',
        narrative: o.description || 'See original SAM.gov notice for full details.',
        uiLink: o.uiLink || 'https://sam.gov'
      }
    }));
    res.json({ results: mapped, count: mapped.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/places/search', async (req, res) => {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey || apiKey.includes('your_')) {
    return res.status(400).json({
      error: 'GOOGLE_MAPS_API_KEY is not configured on the server (.env file).'
    });
  }
  const { query, location } = req.body;
  const textQuery = `${query || 'contractor'} near ${location || 'New York, NY'}`;
  try {
    const response = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.websiteUri,places.rating'
      },
      body: JSON.stringify({ textQuery, maxResultCount: 12 })
    });
    if (!response.ok) {
      const txt = await response.text();
      return res.status(response.status).json({ error: `Google Places API error: ${txt}` });
    }
    const data = await response.json();
    const subs = (data.places || []).map(p => ({
      placeId: p.id,
      company: p.displayName?.text || 'Unnamed Business',
      address: p.formattedAddress || 'Address not listed',
      phone: p.nationalPhoneNumber || '',
      email: '',
      emailStatus: 'Unverified',
      website: p.websiteUri || '',
      rating: p.rating || null,
      status: 'Pending Review',
      source: `Google Maps (${new Date().toISOString().slice(0, 10)})`
    }));
    res.json({ results: subs, count: subs.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/export/backup', (req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="prime-bid-backup.json"');
  res.setHeader('Content-Type', 'application/json');
  res.send(JSON.stringify(readDB(), null, 2));
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Prime Bid Command Center running on http://localhost:${PORT}`);
});
