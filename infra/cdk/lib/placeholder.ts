/** Inline handler used until the real API, socket and executor code lands (#13, #14, #7). */
export const PLACEHOLDER_HANDLER = `
exports.handler = async (event) => {
  console.log(JSON.stringify({ placeholder: process.env.ZIPLINE_ROLE, event }));
  if (event && event.requestContext && event.requestContext.connectionId) return { statusCode: 200 };
  if (event && event.Records) return { batchItemFailures: [] };
  return { statusCode: 501, body: JSON.stringify({ error: "not implemented", role: process.env.ZIPLINE_ROLE }) };
};
`;
