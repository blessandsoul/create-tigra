import { authLinkStore } from './auth-link-store.js';

const recoveryLinks = authLinkStore('pw-reset:', 'pw-reset-user:', 'pw-reset-order:');

export const issueRecoveryToken = recoveryLinks.issue;
export const findRecoveryOwner = recoveryLinks.findOwner;
export const consumeRecoveryToken = recoveryLinks.consume;
