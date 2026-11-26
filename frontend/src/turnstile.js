// Cloudflare Turnstile ("verify you are human") for the teacher login form.
// The Worker checks the token with Cloudflare before the password, so the
// password cannot be guessed by a script.

const SITE_KEY = import.meta.env.VITE_TURNSTILE_SITE_KEY ?? '';
const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onTurnstileLoad';

let loader = null;

function loadTurnstile() {
  loader ??= new Promise((resolve, reject) => {
    window.onTurnstileLoad = () => resolve(window.turnstile);
    const script = document.createElement('script');
    script.src = SCRIPT_URL;
    script.async = true;
    script.onerror = () => {
      loader = null;
      script.remove();
      reject(new Error('Could not load the "verify you are human" check. Check the connection and reload the page.'));
    };
    document.head.append(script);
  });
  return loader;
}

// Renders the widget into container. onChange(true) fires when a token is
// ready, onChange(false) when it expires, fails or is used up by reset().
export async function mountTurnstile(container, { action, onChange }) {
  if (!SITE_KEY) {
    throw new Error('The login check is not configured (VITE_TURNSTILE_SITE_KEY is missing). Tell whoever set up the console.');
  }
  const turnstile = await loadTurnstile();
  let token = '';
  const set = (value) => {
    token = value;
    onChange(token !== '');
  };
  const widgetId = turnstile.render(container, {
    sitekey: SITE_KEY,
    action,
    theme: 'auto',
    size: 'flexible',
    callback: (value) => set(value),
    'expired-callback': () => set(''),
    'error-callback': () => set(''),
  });
  return {
    token: () => token,
    // Tokens are single use: get a new one after every login attempt.
    reset() {
      set('');
      turnstile.reset(widgetId);
    },
  };
}
