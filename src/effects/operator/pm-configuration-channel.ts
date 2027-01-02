import { errorBody, rejectQuery, sendRefusal, type OperatorRead } from './http-helpers';

/** Same native-only boundary as the PM Thread; the token remains in the host. */
export function admitPmConfigurationChannel(input: OperatorRead): boolean {
  if (input.request.headers.origin !== undefined || input.request.headers['sec-fetch-site'] !== undefined) {
    sendRefusal(input.request, input.response, 403, errorBody('origin_not_allowed', 'Only the native desktop channel can configure the PM.', 'Use the desktop app.'));
    return false;
  }
  return !rejectQuery(input, 'PM configuration takes no query parameters.', 'Remove query parameters.');
}
