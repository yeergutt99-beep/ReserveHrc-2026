const test = require('node:test');
const assert = require('node:assert/strict');
const { getFirestore } = require('firebase-admin/firestore');
const { updateNewYearEvent } = require('../index');
const { createNewYearEvent } = require('../new-year');

const db = getFirestore();
const eventPath = 'companies/hrc/newYearEvents/new-year-2026';

function setup(t) {
  const records = new Map([
    ['users/admin', { companyId: 'hrc', role: 'admin', displayName: 'Admin' }],
    ['users/operator', { companyId: 'hrc', role: 'user', displayName: 'Equipo' }],
    ['users/bot', { companyId: 'hrc', role: 'bot', displayName: 'Bot' }],
    ['users/other', { companyId: 'other-company', role: 'user', displayName: 'Otro equipo' }]
  ]);
  const snapshot = (path) => ({ exists: records.has(path), data: () => structuredClone(records.get(path)) });
  const reference = (path) => ({
    path,
    doc: (id) => reference(`${path}/${id}`),
    collection: (id) => reference(`${path}/${id}`),
    get: async () => snapshot(path)
  });
  let queue = Promise.resolve();
  t.mock.method(db, 'collection', (path) => reference(path));
  t.mock.method(db, 'runTransaction', (handler) => {
    const operation = queue.then(async () => {
      const writes = [];
      const result = await handler({
        get: async (ref) => snapshot(ref.path),
        set: (ref, data) => writes.push([ref.path, structuredClone(data)]),
        delete: (ref) => writes.push([ref.path, null])
      });
      writes.forEach(([path, data]) => data === null ? records.delete(path) : records.set(path, data));
      return result;
    });
    queue = operation.catch(() => {});
    return operation;
  });
  const call = (data, uid = 'admin') => updateNewYearEvent.run({ auth: uid ? { uid } : null, data });
  return { records, call };
}

function createPayload(id, overrides = {}) {
  return {
    action: 'saveBooking', bookingId: id, requestId: `request-${id}`, expectedVersion: 0,
    fields: {
      name: 'Cliente', adults: 2, children: 0, status: 'paid', paymentCurrency: 'USD',
      contact: '', veggieCount: 0, drinksA: 0, drinksB: 0, allergies: '', notes: '', ...overrides
    }
  };
}

test('la callable requiere autenticación y un rol humano del equipo', async (t) => {
  const { call, records } = setup(t);
  await assert.rejects(call(createPayload('one'), null), { code: 'unauthenticated' });
  await assert.rejects(call(createPayload('one'), 'bot'), { code: 'permission-denied' });
  assert.equal(records.has(eventPath), false);
});

test('la empresa se obtiene del perfil autenticado y descarta una empresa enviada por el cliente', async (t) => {
  const { call, records } = setup(t);
  await call({ ...createPayload('one'), companyId: 'hrc' }, 'other');
  assert.equal(records.has(eventPath), false);
  assert.equal(records.has('companies/other-company/newYearEvents/new-year-2026/bookings/one'), true);
});

test('reintentar una misma solicitud no duplica la reserva ni el contador', async (t) => {
  const { call, records } = setup(t);
  const payload = createPayload('one');
  const first = await call(payload);
  const repeated = await call(payload);
  assert.equal(first.bookingVersion, 1);
  assert.equal(repeated.bookingVersion, 1);
  assert.equal(records.get(eventPath).paidPeople, 2);
  assert.equal(records.get(eventPath).revision, 1);
});

test('el saldo calculado se persiste con el precio oficial y el pago parcial', async (t) => {
  const { call, records } = setup(t);
  await call(createPayload('balance', { adults:2, children:1, status:'partial', paymentAmount:100, totalAmountUsd:1, balanceDueUsd:0 }));
  const booking = records.get(`${eventPath}/bookings/balance`);
  assert.equal(booking.totalAmountUsd,330);
  assert.equal(booking.balanceDueUsd,230);
  assert.equal(records.get(eventPath).paidPeople,3);
});

test('reintentar el saldo recibido en recepción no duplica el pago ni el cupo', async (t) => {
  const {call,records}=setup(t);
  await call({...createPayload('reception',{status:'partial',paymentAmount:100}),tableId:25});
  const payload={action:'completePayment',bookingId:'reception',requestId:'reception-payment',expectedVersion:1,receivedAmountUsd:150,paymentVerified:true};
  await call(payload);
  await call(payload);
  const booking=records.get(`${eventPath}/bookings/reception`);
  assert.equal(booking.paymentAmount,250);
  assert.equal(booking.version,2);
  assert.equal(booking.status,'paid');
  assert.equal(records.get(eventPath).paidPeople,2);
  assert.equal(records.get(eventPath).revision,2);
  await call({action:'checkIn',bookingId:'reception',requestId:'reception-arrival',expectedVersion:2,arrived:true});
  assert.equal(records.get(`${eventPath}/bookings/reception`).arrived,true);
});

test('un saldo o una versión desactualizados se rechazan sin registrar importes parciales', async (t) => {
  const {call,records}=setup(t);
  await call(createPayload('reception-stale',{status:'partial',paymentAmount:100}));
  const before=structuredClone(records.get(`${eventPath}/bookings/reception-stale`));
  const payload={action:'completePayment',bookingId:'reception-stale',requestId:'reception-stale-pay',expectedVersion:1,receivedAmountUsd:150,paymentVerified:true};
  await assert.rejects(call({...payload,receivedAmountUsd:149}),{code:'failed-precondition'});
  await assert.rejects(call({...payload,expectedVersion:0}),{code:'failed-precondition'});
  assert.deepEqual(records.get(`${eventPath}/bookings/reception-stale`),before);
  assert.equal(records.get(eventPath).revision,1);
});

test('eliminar y reintentar la eliminación libera asientos una sola vez y rechaza una versión anterior', async (t) => {
  const { call, records } = setup(t);
  await call({ ...createPayload('delete-me', { status:'partial', paymentAmount:50 }), tableId:25 });
  const payload = { action:'deleteBooking', bookingId:'delete-me', requestId:'delete-request', expectedVersion:1 };
  await assert.rejects(call({ ...payload, expectedVersion:0 }), {code:'failed-precondition'});
  assert.equal(records.get(eventPath).tableOccupancy[25],2);
  await call(payload);
  const event = structuredClone(records.get(eventPath));
  assert.equal(records.has(`${eventPath}/bookings/delete-me`),false);
  assert.equal(event.tableOccupancy[25],0);
  assert.equal(event.paidPeople,0);
  await call(payload);
  assert.deepEqual(records.get(eventPath),event);
});

test('eliminar en otra empresa no elimina un cliente de la empresa original', async (t) => {
  const { call, records } = setup(t);
  await call(createPayload('private-booking'));
  await call({ action:'deleteBooking', bookingId:'private-booking', requestId:'delete-other-company', expectedVersion:1 }, 'other');
  assert.equal(records.has(`${eventPath}/bookings/private-booking`),true);
  assert.equal(records.get(eventPath).paidPeople,2);
});

test('los platos por persona se guardan en la transacción y una elección inválida no cambia el cliente', async (t) => {
  const { call, records } = setup(t);
  const payload = createPayload('meals', { mainCourses: ['bondiola', 'ojo-de-bife'] });
  await call(payload);
  const bookingPath = `${eventPath}/bookings/meals`;
  const before = structuredClone(records.get(bookingPath));
  assert.deepEqual(before.mainCourses, ['bondiola', 'ojo-de-bife']);
  await assert.rejects(call({ ...payload, expectedVersion: 1, requestId: 'invalid-meals', fields: { ...payload.fields, mainCourses: ['otro', 'peceto'] } }), { code: 'invalid-argument' });
  assert.deepEqual(records.get(bookingPath), before);
  assert.equal(records.get(eventPath).revision, 1);
});

test('una edición con versión anterior se rechaza sin cambios parciales', async (t) => {
  const { call, records } = setup(t);
  await call(createPayload('one'));
  const before = structuredClone(records.get(eventPath));
  await assert.rejects(call({ action: 'assign', requestId: 'assign-stale', bookingId: 'one', expectedVersion: 0, tableId: 11, count: 2 }), { code: 'failed-precondition' });
  assert.deepEqual(records.get(eventPath), before);
  assert.deepEqual(records.get(`${eventPath}/bookings/one`).placements, []);
});

test('confirmaciones concurrentes vuelven a verificar el cupo dentro de la transacción', async (t) => {
  const { call, records } = setup(t);
  records.set(eventPath, { ...createNewYearEvent('hrc'), capacity: 3 });
  const results = await Promise.allSettled([call(createPayload('one')), call(createPayload('two'))]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.find((result) => result.status === 'rejected').reason.code, 'resource-exhausted');
  assert.equal(records.get(eventPath).paidPeople, 2);
  assert.equal([...records.keys()].filter((path) => path.startsWith(`${eventPath}/bookings/`)).length, 1);
});

test('pago parcial, asignación y pago completo se guardan sin duplicar asientos ni cupo', async (t) => {
  const { call, records } = setup(t);
  const payload = createPayload('partial', { status: 'partial', paymentAmount: 50 });
  await call(payload);
  await call({ action: 'assign', bookingId: 'partial', requestId: 'partial-seat', expectedVersion: 1, tableId: 25, count: 2 });
  await call({ ...payload, expectedVersion: 2, requestId: 'partial-paid', fields: { ...payload.fields, status: 'paid', paymentAmount: 250 } });
  const booking = records.get(`${eventPath}/bookings/partial`);
  assert.equal(booking.paymentStatus, 'paid');
  assert.equal(booking.paymentAmount, 250);
  assert.deepEqual(booking.placements, [{tableId:25,count:2}]);
  assert.equal(records.get(eventPath).paidPeople, 2);
  assert.equal(records.get(eventPath).tableOccupancy[25], 2);
});

test('un pago parcial inválido y la sobreventa concurrente se rechazan sin escrituras parciales', async (t) => {
  const { call, records } = setup(t);
  await assert.rejects(call(createPayload('invalid-partial', { status:'partial', paymentAmount:0 })), {code:'invalid-argument'});
  assert.equal(records.has(eventPath), false);
  records.set(eventPath, { ...createNewYearEvent('hrc'), capacity:3 });
  const results = await Promise.allSettled([
    call(createPayload('partial-one', { status:'partial', paymentAmount:50 })),
    call(createPayload('partial-two', { status:'partial', paymentAmount:75 }))
  ]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.code,'resource-exhausted');
  assert.equal(records.get(eventPath).paidPeople,2);
});

test('la configuración rechaza revisiones anteriores y el equipo no modifica el cupo administrativo', async (t) => {
  const { call } = setup(t);
  await call(createPayload('one'));
  await assert.rejects(call({ action: 'combine', requestId: 'combine-stale', expectedRevision: 0, tableIds: [51, 52] }), { code: 'failed-precondition' });
  await assert.rejects(call({ action: 'setCapacity', requestId: 'capacity-user', expectedRevision: 1, capacity: 10 }, 'operator'), { code: 'permission-denied' });
});

test('la callable vence exactamente el 2 de enero a las 00:00 de Ushuaia', async (t) => {
  const { call, records } = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-02T03:00:00Z') });
  await assert.rejects(call(createPayload('one')), { code: 'failed-precondition' });
  assert.equal(records.has(eventPath), false);
});
