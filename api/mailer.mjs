export function createAcsMailer({ client, sender, timeoutMs = 90000 }) {
  if (!client || typeof client.beginSend !== 'function' || !sender) {
    throw new Error('An ACS EmailClient and verified sender are required.');
  }
  return {
    async send({ to, subject, text }) {
      const signal = AbortSignal.timeout(timeoutMs);
      const poller = await client.beginSend({
        senderAddress: sender,
        recipients: { to: [{ address: to }] },
        content: { subject, plainText: text },
      }, { abortSignal: signal });
      const result = await poller.pollUntilDone({ abortSignal: signal });
      if (result?.status !== 'Succeeded') throw new Error('The email service did not accept the message.');
      return { status: 'sent' };
    },
  };
}

export async function createProductionMailer({ endpoint, sender }, credential) {
  const { EmailClient } = await import('@azure/communication-email');
  return createAcsMailer({ client: new EmailClient(endpoint, credential), sender });
}
