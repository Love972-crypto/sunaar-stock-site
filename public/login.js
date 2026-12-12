const $ = (s) => document.querySelector(s);
const form = $('#form');
const error = $('#error');
const submit = $('#submit');

const showError = (msg) => { error.textContent = msg; error.hidden = !msg; };

$('#reveal').addEventListener('click', (e) => {
  const input = $('#password');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  e.currentTarget.textContent = show ? 'Hide' : 'Show';
  e.currentTarget.setAttribute('aria-pressed', String(show));
  input.focus();
});

// Only same-site paths are allowed as the page to return to after signing in.
const nextPath = () => {
  const n = new URLSearchParams(location.search).get('next') || '/';
  return n.startsWith('/') && !n.startsWith('//') ? n : '/';
};

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const user = $('#user').value.trim();
  const password = $('#password').value;
  if (!user || !password) { showError('Enter your user ID and password.'); return; }
  showError('');
  submit.disabled = true;
  submit.textContent = 'Signing in…';
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user, password, remember: $('#remember').checked }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not sign in. Try again.');
    location.replace(nextPath());
  } catch (err) {
    showError(err.message === 'Failed to fetch' ? 'No connection to the server. Check the internet and try again.' : err.message);
    submit.disabled = false;
    submit.textContent = 'Sign in';
    $('#password').select();
  }
});

$('#user').focus();
