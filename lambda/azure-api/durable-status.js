export async function lookup(client, instanceId) {
  try {
    return await client.getStatus(instanceId, { showInput: true });
  } catch (error) {
    // durable-functions 3.7 reports a missing instance as an untyped error.
    if (
      error.message?.startsWith(
        'DurableClient error: Durable Functions extension replied with HTTP 404 response.',
      )
    )
      return null;
    throw error;
  }
}
