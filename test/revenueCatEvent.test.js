const test = require('node:test');
const assert = require('node:assert/strict');
const { webhookAuthorized, parseRevenueCatReceipt } = require('../src/services/revenueCatEvent');

test('webhook authorization requires the exact configured header', () => {
  assert.equal(webhookAuthorized('Bearer secret', 'Bearer secret'), true);
  assert.equal(webhookAuthorized('Bearer other', 'Bearer secret'), false);
  assert.equal(webhookAuthorized(undefined, 'Bearer secret'), false);
  assert.equal(webhookAuthorized('Bearer secret', ''), false);
});

test('receipt parsing validates IDs and deduplicates candidates without inferring entitlements', () => {
  const event = {id:'evt-1',type:'RENEWAL',event_timestamp_ms:1000,environment:'PRODUCTION',product_id:'Pro',app_user_id:'uid1',aliases:['uid1','uid2','$RCAnonymousID:fake']};
  assert.deepEqual(parseRevenueCatReceipt(event),{id:'evt-1',type:'RENEWAL',eventTimestampMs:1000,environment:'PRODUCTION',productId:'Pro',candidateIds:['uid1','uid2']});
  assert.equal(parseRevenueCatReceipt({...event,id:'../../invalid'}),null);
  assert.equal(parseRevenueCatReceipt({...event,event_timestamp_ms:NaN}),null);
  assert.deepEqual(parseRevenueCatReceipt({...event,type:'TRANSFER',transferred_from:['uid1'],transferred_to:['uid2']}).candidateIds,[]);
  assert.deepEqual(parseRevenueCatReceipt({...event,aliases:42}).candidateIds,['uid1']);
});
