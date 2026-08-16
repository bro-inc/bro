// Shown when a running task needs a login and the current site has more than one saved
// option (or none yet) — the phone-side equivalent of browser-agent's terminal `load_login`
// picker. Real data isn't wired up yet: this is seeded with mock entries shaped like what
// wallet.js's identities/siteLogins would actually return, so swapping in the real thing
// later is a data-source change, not a rewrite of this page.
//
// Two sections, not one flat list: whichever single entry was used most recently stands alone
// at the top (no label needed — it's already implied by being first/alone), then a small gray
// divider pill ("OAuth providers"), then every other available provider underneath it. The
// last-used entry is excluded from the provider list below so it doesn't appear twice, even if
// it happens to itself be a provider (not just the password identity, as in this mock data).
const MOCK_LOGINS = [
  {
    key: 'password:akshat@mundra.dev',
    kind: 'password',
    label: 'akshat@mundra.dev',
    icon: '👤',
    lastUsedAt: Date.now() - 1000 * 60 * 20, // 20 min ago
  },
  {
    key: 'google_oauth',
    kind: 'provider',
    label: 'Google',
    icon: '🔴',
    lastUsedAt: Date.now() - 1000 * 60 * 60 * 24 * 3, // 3 days ago
  },
  {
    key: 'github_oauth',
    kind: 'provider',
    label: 'GitHub',
    icon: '🐙',
    lastUsedAt: Date.now() - 1000 * 60 * 60 * 24 * 12, // 12 days ago
  },
];

const loginList = document.getElementById('loginList');
const searchInput = document.getElementById('searchInput');
const addNewBtn = document.getElementById('addNewBtn');

function makeRow(entry) {
  const row = document.createElement('div');
  row.className = 'login-row';

  const icon = document.createElement('div');
  icon.className = `login-icon ${entry.kind === 'password' ? 'avatar' : 'provider'}`;
  icon.textContent = entry.kind === 'password' ? entry.label[0].toUpperCase() : entry.icon;

  const labelWrap = document.createElement('div');
  labelWrap.className = 'login-label';
  const name = document.createElement('span');
  name.className = 'login-name';
  name.textContent = entry.label;
  labelWrap.appendChild(name);

  const chevron = document.createElement('span');
  chevron.className = 'chevron';
  chevron.textContent = '›';

  row.appendChild(icon);
  row.appendChild(labelWrap);
  row.appendChild(chevron);
  row.addEventListener('click', () => selectLogin(entry));
  return row;
}

function renderLogins(logins) {
  loginList.innerHTML = '';
  if (logins.length === 0) return;

  const sorted = [...logins].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  const [lastUsed, ...rest] = sorted;

  loginList.appendChild(makeRow(lastUsed));

  const providers = rest.filter((e) => e.kind === 'provider');
  if (providers.length > 0) {
    const divider = document.createElement('div');
    divider.className = 'section-divider';
    const pill = document.createElement('span');
    pill.className = 'section-pill';
    pill.textContent = 'OAuth providers';
    divider.appendChild(pill);
    loginList.appendChild(divider);
    providers.forEach((entry) => loginList.appendChild(makeRow(entry)));
  }

  // Anything left over (another saved password identity, say) still needs to show up
  // somewhere even though it's neither the top entry nor a provider.
  rest.filter((e) => e.kind !== 'provider').forEach((entry) => loginList.appendChild(makeRow(entry)));

  updateScrollability();
}

// Only turns scrolling on once there's real overflow to scroll — see wallet-picker.css's
// comment on .login-list for why this isn't just left to CSS's own overflow:auto detection.
function updateScrollability() {
  loginList.classList.toggle('scrollable', loginList.scrollHeight > loginList.clientHeight);
}

// Placeholder — wire this to actually resolve the pending load_login call once the backend
// exists (see project notes: this page has no live connection yet).
function selectLogin(entry) {
  console.log('[wallet-picker] selected', entry.key);
}

searchInput.addEventListener('input', () => {
  const q = searchInput.value.trim().toLowerCase();
  const filtered = q ? MOCK_LOGINS.filter((e) => e.label.toLowerCase().includes(q)) : MOCK_LOGINS;
  renderLogins(filtered);
});

addNewBtn.addEventListener('click', () => {
  console.log('[wallet-picker] add new login');
});

renderLogins(MOCK_LOGINS);
