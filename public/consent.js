(() => {
  const pending = document.querySelector('main').dataset.pending;
  const status = document.getElementById('status');
  const post = async (url, body) => {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Request failed');
    return data;
  };
  document.getElementById('approve').addEventListener('click', async () => {
    status.textContent = 'Waiting for your passkey…';
    try {
      const optionsJSON = await post('/consent/options', { pending });
      const response = await SimpleWebAuthnBrowser.startAuthentication({ optionsJSON });
      const { redirect } = await post('/consent/verify', { pending, response });
      status.textContent = 'Approved. Returning to Claude…';
      window.location.assign(redirect);
    } catch (err) {
      status.textContent = `Not approved: ${err.message}`;
    }
  });
  document.getElementById('deny').addEventListener('click', async () => {
    try {
      const { redirect } = await post('/consent/deny', { pending });
      window.location.assign(redirect);
    } catch (err) {
      status.textContent = err.message;
    }
  });
})();
