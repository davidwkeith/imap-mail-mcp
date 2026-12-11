(() => {
  const status = document.getElementById('status');
  const post = async (url, body) => {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Request failed');
    return data;
  };
  document.getElementById('register').addEventListener('click', async () => {
    const code = document.getElementById('code').value.trim();
    status.textContent = 'Creating the passkey…';
    try {
      const optionsJSON = await post('/setup/options', { code });
      const response = await SimpleWebAuthnBrowser.startRegistration({ optionsJSON });
      await post('/setup/verify', { code, response });
      status.textContent = 'Passkey saved. You can close this page and add the connector in Claude.';
    } catch (err) {
      status.textContent = `Not saved: ${err.message}`;
    }
  });
})();
