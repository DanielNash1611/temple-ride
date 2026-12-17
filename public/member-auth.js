const trigger = document.querySelector('#member-account');
const dialog = document.querySelector('#member-account-dialog');
let session = { signedIn: false, name: '' };

export function memberName() { return session.name; }

function render() {
  trigger.textContent = session.signedIn ? 'Account' : 'Sign in';
  dialog.querySelector('#member-account-description').textContent = session.signedIn
    ? (session.name ? `Signed in as ${session.name}. Your name can be filled in on new ride forms. Nothing is posted until you submit.` : 'You’re signed in. You can enter your name when you sign up for a ride.')
    : 'Sign in with Google to fill in your name on new ride forms. Or continue as a guest. Sign-in doesn’t change who can see or edit the shared roster.';
  dialog.querySelector('#member-account-start').hidden = session.signedIn;
  dialog.querySelector('#member-account-end').hidden = !session.signedIn;
  dialog.querySelector('#member-account-close').textContent = session.signedIn ? 'Done' : 'Continue as guest';
}

if (trigger && dialog && !new URLSearchParams(location.search).has('preview')) {
  const url = new URL(location.href);
  if (url.searchParams.has('memberLogin')) {
    url.searchParams.delete('memberLogin');
    history.replaceState(null, '', url);
    const status = document.querySelector('#member-account-status');
    status.textContent = 'Couldn’t sign in. You can try again or keep using Temple Ride as a guest.';
    status.hidden = false;
  }
  fetch('/api/member-auth/session', { cache: 'no-store' })
    .then(async response => {
      if (!response.ok) return;
      session = await response.json();
      render();
      trigger.hidden = false;
    }).catch(() => {});
  trigger.addEventListener('click', () => {
    dialog.querySelector('#member-account-error').textContent = '';
    dialog.showModal();
  });
  dialog.querySelector('#member-account-start').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('button');
    button.disabled = true;
    try {
      const response = await fetch('/api/member-auth/start?from=' + encodeURIComponent(location.hash),
        { method: 'POST', mode: 'cors', cache: 'no-store' });
      if (!response.ok) throw new Error();
      const { authorizationUrl } = await response.json();
      if (dialog.open) location.assign(authorizationUrl);
    } catch {
      dialog.querySelector('#member-account-error').textContent = 'Couldn’t start sign-in. Try again or continue as a guest.';
    } finally { button.disabled = false; }
  });
  dialog.querySelector('#member-account-close').addEventListener('click', () => dialog.close());
  dialog.querySelector('#member-account-end').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const response = await fetch('/api/member-auth/sign-out', { method: 'POST', cache: 'no-store' });
      if (!response.ok) throw new Error();
      session = { signedIn: false, name: '' };
      render();
      dialog.close();
      trigger.focus();
    } catch {
      dialog.querySelector('#member-account-error').textContent = 'Couldn’t sign out. Please try again.';
    } finally { button.disabled = false; }
  });
}
