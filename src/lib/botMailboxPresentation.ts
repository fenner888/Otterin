import { ComputerBridgeError } from '@auth/computerBridge';

export function mailboxReadError(cause: unknown): string {
  if (cause instanceof ComputerBridgeError) {
    switch (cause.code) {
      case 'authorization_failed':
        return "Mailbox unavailable or not permitted — update Connector or check this iPhone's permissions on the Mac.";
      case 'permission_denied':
        return 'Start sessions is not allowed for this iPhone. Check its permissions in Connector on the computer.';
      case 'unsupported_method':
        return 'Update Connector on the computer, then try again in Settings → Bot mailbox.';
      case 'not_paired':
        return 'This computer is no longer paired. Choose a paired computer.';
      case 'unavailable':
        return 'Could not reach Connector. Check that the computer is awake and connected, then retry.';
      case 'busy':
      case 'rate_limited':
        return 'Connector is busy. Wait a moment and retry.';
    }
  }
  return 'Could not verify the mailbox response. Check Connector and retry.';
}
