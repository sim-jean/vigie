'use strict';
// Keeps renderer errors where the snapshot probe can read them.
window.__errors = [];
addEventListener('error', e => window.__errors.push(String(e.message) + ' @' + (e.filename || '').split('/').pop() + ':' + e.lineno));
addEventListener('unhandledrejection', e => window.__errors.push('rejection: ' + (e.reason && e.reason.stack || e.reason)));
