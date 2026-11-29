const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TABLE_IDS,
  MAX_CAPACITY,
  calculateNewYearBalance,
  createNewYearEvent,
  changeNewYearBooking,
  changeNewYearConfiguration
} = require('../new-year');

const actor = { uid: 'operator-1', name: 'Operador', role: 'admin' };
const now = new Date('2026-11-18T20:00:00Z');

function fields(overrides = {}) {
  return {
    name: 'Cliente de prueba', contact: 'cliente@example.com', adults: 2, children: 0, status: 'pending',
    paymentAmount: null, paymentCurrency: 'USD', allergies: '', notes: '', ...overrides
  };
}

function save(event, previous, overrides = {}, extra = {}) {
  return changeNewYearBooking(event, previous, 'saveBooking', { fields: fields(overrides), ...extra }, actor, now);
}

test('2 adultos y 1 menor suman USD 330 y el saldo resta lo abonado con precisión de centavos', () => {
  const pending = save(createNewYearEvent('hrc'), null, { adults: 2, children: 1 });
  assert.equal(pending.booking.totalAmountUsd, 330);
  assert.equal(pending.booking.paymentAmountUsd, 0);
  assert.equal(pending.booking.balanceDueUsd, 330);
  const partial = save(pending.event, pending.booking, { adults: 2, children: 1, status: 'partial', paymentAmount: 100.10 });
  assert.equal(partial.booking.balanceDueUsd, 229.90);
  assert.equal(partial.booking.paymentAmountUsd, 100.10);
  const changed = save(partial.event, partial.booking, { adults: 1, children: 2, status: 'partial', paymentAmount: 100.10 });
  assert.equal(changed.booking.totalAmountUsd, 285);
  assert.equal(changed.booking.balanceDueUsd, 184.90);
});

test('el total se calcula en el servidor y no se aceptan totales o equivalentes USD inventados por el cliente', () => {
  const saved = save(createNewYearEvent('hrc'), null, { adults: 2, children: 1, status: 'partial', paymentAmount: 100, paymentAmountUsd: 9999, totalAmountUsd: 1, balanceDueUsd: 0 });
  assert.equal(saved.booking.totalAmountUsd, 330);
  assert.equal(saved.booking.paymentAmountUsd, 100);
  assert.equal(saved.booking.balanceDueUsd, 230);
});

test('otras monedas necesitan un equivalente USD y actualizar el importe evita usar una conversión anterior', () => {
  const saved = save(createNewYearEvent('hrc'), null, { adults: 2, children: 1, status: 'partial', paymentAmount: 100000, paymentCurrency: 'ARS' });
  assert.equal(saved.booking.totalAmountUsd, 330);
  assert.equal(saved.booking.balanceDueUsd, null);
  const converted = save(saved.event, saved.booking, { adults: 2, children: 1, status: 'partial', paymentAmount: 100000, paymentCurrency: 'ARS', paymentAmountUsd: 80 });
  assert.equal(converted.booking.balanceDueUsd, 250);
  const unchanged = save(converted.event, converted.booking, { adults: 2, children: 1, status: 'partial', paymentAmount: 100000, paymentCurrency: 'ARS', notes: 'Edición de cliente anterior' });
  assert.equal(unchanged.booking.balanceDueUsd, 250);
  const changed = save(unchanged.event, unchanged.booking, { adults: 2, children: 1, status: 'partial', paymentAmount: 200000, paymentCurrency: 'ARS' });
  assert.equal(changed.booking.balanceDueUsd, null);
  for (const invalid of [-1, NaN, Infinity, '80', 1e12 + 1]) {
    assert.throws(() => save(saved.event, saved.booking, { status: 'partial', paymentAmount: 100000, paymentCurrency: 'ARS', paymentAmountUsd: invalid }), /equivalente/);
  }
});

test('un excedente nunca produce saldo negativo y completar el saldo no cambia automáticamente el estado', () => {
  const saved = save(createNewYearEvent('hrc'), null, { adults: 2, children: 1, status: 'partial', paymentAmount: 400 });
  assert.equal(saved.booking.balanceDueUsd, 0);
  assert.equal(saved.booking.overpaymentUsd, 70);
  assert.equal(saved.booking.status, 'partial');
});

test('los registros antiguos pagados sin monto conservan el saldo desconocido y los pendientes parten de cero', () => {
  assert.equal(calculateNewYearBalance({ adults: 2, children: 1, status: 'paid', paymentCurrency: 'USD', paymentAmount: null }).balanceDueUsd, null);
  assert.equal(calculateNewYearBalance({ adults: 0, children: 2, status: 'pending', paymentCurrency: 'USD', paymentAmount: null }).balanceDueUsd, 160);
  assert.equal(calculateNewYearBalance({ adults: 2, children: 0, status: 'paid', paymentCurrency: 'USD', paymentAmount: 200 }).balanceDueUsd, 50);
});

test('recepción registra solo el saldo verificado y conserva mesas, platos y cupo', () => {
  const partial = save(createNewYearEvent('hrc'), null, { adults:2, children:1, status:'partial', paymentAmount:100, mainCourses:['bondiola','peceto','ojo-de-bife'] }, {tableId:25});
  const payload = {receivedAmountUsd:230,paymentVerified:true};
  const before = structuredClone(partial);
  assert.throws(()=>changeNewYearBooking(partial.event,partial.booking,'completePayment',{...payload,paymentVerified:false},actor,now),/verificó/);
  assert.throws(()=>changeNewYearBooking(partial.event,partial.booking,'completePayment',{...payload,receivedAmountUsd:229.99},actor,now),/saldo cambió/);
  assert.deepEqual(partial,before);
  const paid = changeNewYearBooking(partial.event,partial.booking,'completePayment',payload,actor,now);
  assert.equal(paid.booking.paymentAmount,330);
  assert.equal(paid.booking.balanceDueUsd,0);
  assert.equal(paid.booking.status,'paid');
  assert.equal(paid.booking.paymentVerifiedBy,actor.uid);
  assert.deepEqual(paid.booking.placements,partial.booking.placements);
  assert.deepEqual(paid.booking.mainCourses,partial.booking.mainCourses);
  assert.equal(paid.event.paidPeople,3);
  assert.equal(paid.event.tableOccupancy[25],3);
});

test('recepción no inventa montos antiguos ni convierte automáticamente pagos en otra moneda', () => {
  const legacy = save(createNewYearEvent('hrc'),null,{status:'paid'});
  assert.throws(()=>changeNewYearBooking(legacy.event,legacy.booking,'completePayment',{receivedAmountUsd:250,paymentVerified:true},actor,now),/datos del pago/);
  const foreign = save(createNewYearEvent('hrc'),null,{status:'partial',paymentAmount:100000,paymentCurrency:'ARS',paymentAmountUsd:100});
  assert.throws(()=>changeNewYearBooking(foreign.event,foreign.booking,'completePayment',{receivedAmountUsd:150,paymentVerified:true},actor,now),/otra moneda/);
  const covered = save(foreign.event,foreign.booking,{status:'partial',paymentAmount:250000,paymentCurrency:'ARS',paymentAmountUsd:250});
  const verified = changeNewYearBooking(covered.event,covered.booking,'completePayment',{receivedAmountUsd:0,paymentVerified:true},actor,now);
  assert.equal(verified.booking.status,'paid');
  assert.equal(verified.booking.paymentCurrency,'ARS');
  assert.equal(verified.booking.paymentAmount,250000);
  assert.equal(verified.booking.balanceDueUsd,0);
});

test('la recepción de pendientes respeta el cupo y una cancelada no puede completar el pago', () => {
  const pending = save({...createNewYearEvent('hrc'),capacity:1},null);
  assert.throws(()=>changeNewYearBooking(pending.event,pending.booking,'completePayment',{receivedAmountUsd:250,paymentVerified:true},actor,now),/tope/);
  const cancelled = save(createNewYearEvent('hrc'),null,{status:'cancelled'});
  assert.throws(()=>changeNewYearBooking(cancelled.event,cancelled.booking,'completePayment',{receivedAmountUsd:250,paymentVerified:true},actor,now),/cancelada/);
});

test('marcar llegada requiere pago completo registrado y todos los lugares asignados; deshacer conserva el cupo', () => {
  const underpaid = save(createNewYearEvent('hrc'),null,{status:'paid',paymentAmount:200},{tableId:25});
  assert.throws(()=>changeNewYearBooking(underpaid.event,underpaid.booking,'checkIn',{arrived:true},actor,now),/pago completo/);
  const unseated = save(createNewYearEvent('hrc'),null,{status:'paid',paymentAmount:250});
  assert.throws(()=>changeNewYearBooking(unseated.event,unseated.booking,'checkIn',{arrived:true},actor,now),/todos los lugares/);
  const seated = changeNewYearBooking(unseated.event,unseated.booking,'assign',{tableId:25,count:2},actor,now);
  const arrived = changeNewYearBooking(seated.event,seated.booking,'checkIn',{arrived:true},actor,now);
  assert.equal(arrived.booking.arrivedAt,now);
  assert.equal(arrived.booking.arrivedBy,actor.uid);
  const undone = changeNewYearBooking(arrived.event,arrived.booking,'checkIn',{arrived:false},actor,now);
  assert.equal(undone.booking.arrived,false);
  assert.equal(undone.booking.arrivedAt,null);
  assert.equal(undone.event.paidPeople,2);
  assert.equal(undone.event.tableOccupancy[25],2);
});

test('eliminar una reserva pagada libera solo sus lugares y conserva al otro cliente de la mesa', () => {
  const first = save(createNewYearEvent('hrc'), null, { status: 'paid' }, { tableId: 25 });
  const second = save(first.event, null, { status: 'partial', paymentAmount: 50 }, { tableId: 25 });
  const before = structuredClone(second);
  const deleted = changeNewYearBooking(second.event, second.booking, 'deleteBooking', {}, actor, now);
  assert.equal(deleted.booking, null);
  assert.equal(deleted.event.paidPeople, 2);
  assert.equal(deleted.event.tableOccupancy[25], 2);
  assert.deepEqual(second, before);
});

test('eliminar pendientes y cancelados no descuenta cupo confirmado ni vuelve a liberar una reserva cancelada', () => {
  const pending = save(createNewYearEvent('hrc'), null);
  const deletedPending = changeNewYearBooking(pending.event, pending.booking, 'deleteBooking', {}, actor, now);
  assert.equal(deletedPending.event.pendingPeople, 0);
  assert.equal(deletedPending.event.paidPeople, 0);
  const cancelled = save(deletedPending.event, null, { status: 'cancelled' });
  const deletedCancelled = changeNewYearBooking(cancelled.event, cancelled.booking, 'deleteBooking', {}, actor, now);
  assert.equal(deletedCancelled.event.pendingPeople, 0);
  assert.equal(deletedCancelled.event.paidPeople, 0);
});

test('el plano contiene 44 mesas de cuatro lugares con las cuatro filas corregidas', () => {
  assert.equal(MAX_CAPACITY, 176);
  assert.deepEqual(TABLE_IDS.filter((id) => id >= 40 && id < 50), [40, 41, 42, 43, 44, 45]);
  for (const row of [10, 20, 30]) {
    assert.deepEqual(TABLE_IDS.filter((id) => id >= row && id < row + 10), Array.from({ length: 7 }, (_, index) => row + index));
  }
});

test('los pendientes se registran sin descontar cupo y confirmar el pago actualiza ambos contadores', () => {
  const pending = save(createNewYearEvent('hrc'), null);
  assert.equal(pending.event.pendingPeople, 2);
  assert.equal(pending.event.paidPeople, 0);
  assert.deepEqual(pending.booking.placements, []);
  const paid = changeNewYearBooking(pending.event, pending.booking, 'setStatus', { status: 'paid' }, actor, now);
  assert.equal(paid.event.pendingPeople, 0);
  assert.equal(paid.event.paidPeople, 2);
  assert.equal(paid.booking.paymentVerifiedBy, actor.uid);
});

test('el pago parcial requiere monto positivo y reserva cupo sin perder la moneda ni los platos', () => {
  const event = createNewYearEvent('hrc');
  for (const paymentAmount of [null, 0, -1, NaN, Infinity, '50', 1e12 + 1]) {
    assert.throws(() => save(event, null, { status: 'partial', paymentAmount }));
  }
  const result = save(event, null, { status: 'partial', paymentAmount: 75.5, paymentCurrency: 'ARS', mainCourses: ['bondiola', 'peceto'] });
  assert.equal(result.booking.status, 'partial');
  assert.equal(result.booking.paymentStatus, 'partial');
  assert.equal(result.booking.paymentAmount, 75.5);
  assert.equal(result.booking.paymentCurrency, 'ARS');
  assert.deepEqual(result.booking.mainCourses, ['bondiola', 'peceto']);
  assert.equal(result.event.paidPeople, 2);
  assert.equal(result.event.pendingPeople, 0);
  assert.equal(result.booking.paymentVerifiedAt, undefined);
});

test('un pago parcial permite asignar mesas y completar el pago conserva la ubicación sin duplicar cupo', () => {
  const pending = save(createNewYearEvent('hrc'), null);
  const partial = save(pending.event, pending.booking, { status: 'partial', paymentAmount: 50 });
  assert.equal(partial.event.pendingPeople, 0);
  const assigned = changeNewYearBooking(partial.event, partial.booking, 'assign', { tableId: 25, count: 2 }, actor, now);
  assert.deepEqual(assigned.booking.placements, [{ tableId: 25, count: 2 }]);
  assert.throws(() => changeNewYearBooking(assigned.event, assigned.booking, 'checkIn', { arrived: true }, actor, now), /pago verificado/);
  const updated = save(assigned.event, assigned.booking, { status: 'partial', paymentAmount: 100 });
  assert.equal(updated.booking.paymentAmount, 100);
  assert.deepEqual(updated.booking.placements, assigned.booking.placements);
  const paid = save(updated.event, updated.booking, { status: 'paid', paymentAmount: 250 });
  assert.deepEqual(paid.booking.placements, assigned.booking.placements);
  assert.equal(paid.event.paidPeople, 2);
  assert.equal(paid.event.tableOccupancy[25], 2);
  assert.equal(paid.booking.paymentStatus, 'paid');
  assert.equal(paid.booking.paymentVerifiedBy, actor.uid);
  const arrived = changeNewYearBooking(paid.event, paid.booking, 'checkIn', { arrived: true }, actor, now);
  assert.equal(arrived.booking.arrived, true);
});

test('el pago parcial se puede crear en una mesa compartida y respeta el límite de cuatro lugares', () => {
  const first = save(createNewYearEvent('hrc'), null, { status: 'paid' }, { tableId: 25 });
  assert.throws(() => save(first.event, null, { status: 'partial', adults: 3, paymentAmount: 50 }, { tableId: 25 }), /quedan 2/);
  const partial = save(first.event, null, { status: 'partial', paymentAmount: 50 }, { tableId: 25 });
  assert.equal(partial.event.tableOccupancy[25], 4);
  assert.equal(partial.event.paidPeople, 4);
});

test('cancelar pago parcial libera lugares y cupo, preservando el monto abonado', () => {
  const partial = save(createNewYearEvent('hrc'), null, { status: 'partial', paymentAmount: 100 }, { tableId: 51 });
  const cancelled = changeNewYearBooking(partial.event, partial.booking, 'setStatus', { status: 'cancelled' }, actor, now);
  assert.equal(cancelled.event.tableOccupancy[51], 0);
  assert.equal(cancelled.event.paidPeople, 0);
  assert.equal(cancelled.booking.paymentStatus, 'partial');
  assert.equal(cancelled.booking.paymentAmount, 100);
  assert.deepEqual(cancelled.booking.placements, []);
});

test('los pagos parciales respetan el cupo global y setStatus exige un monto previo', () => {
  const event = { ...createNewYearEvent('hrc'), capacity: 3 };
  const partial = save(event, null, { status: 'partial', paymentAmount: 10 });
  assert.throws(() => save(partial.event, null, { status: 'partial', paymentAmount: 20 }), /supera el tope/);
  assert.throws(() => save(partial.event, null, { status: 'paid' }), /supera el tope/);
  const pending = save(createNewYearEvent('hrc'), null);
  assert.throws(() => changeNewYearBooking(pending.event, pending.booking, 'setStatus', { status: 'partial' }, actor, now), /monto abonado/);
  const withAmount = save(pending.event, pending.booking, { paymentAmount: 50 });
  const changed = changeNewYearBooking(withAmount.event, withAmount.booking, 'setStatus', { status: 'partial' }, actor, now);
  assert.equal(changed.booking.paymentStatus, 'partial');
});

test('el cupo se verifica sobre el estado actual del evento', () => {
  const event = { ...createNewYearEvent('hrc'), capacity: 3 };
  const first = save(event, null, { status: 'paid' });
  assert.throws(() => save(first.event, null, { status: 'paid' }), /supera el tope/);
  assert.equal(first.event.paidPeople, 2);
});

test('una reserva pendiente no puede recibir lugares ni marcar llegada', () => {
  const pending = save(createNewYearEvent('hrc'), null);
  assert.throws(() => changeNewYearBooking(pending.event, pending.booking, 'assign', { tableId: 11, count: 1 }, actor, now), /Verificá el pago/);
  assert.throws(() => changeNewYearBooking(pending.event, pending.booking, 'checkIn', { arrived: true }, actor, now), /pago verificado/);
});

test('distintos grupos pueden compartir una mesa hasta cuatro personas', () => {
  const first = save(createNewYearEvent('hrc'), null, { status: 'paid' }, { tableId: 11 });
  const second = save(first.event, null, { name: 'Otro cliente', status: 'paid' }, { tableId: 11 });
  assert.equal(second.event.tableOccupancy[11], 4);
  assert.throws(() => save(second.event, null, { adults: 1, status: 'paid' }, { tableId: 11 }), /suficientes lugares/);
});

test('combinar 51 y 52 permite ocho lugares y descombinar conserva los asientos y pagos', () => {
  const combined = changeNewYearConfiguration(createNewYearEvent('hrc'), 'combine', { tableIds: [51, 52] }, actor);
  const saved = save(combined, null, { adults: 6, status: 'paid' }, { tableId: 52 });
  assert.deepEqual(saved.booking.placements, [{ tableId: 51, count: 4 }, { tableId: 52, count: 2 }]);
  const separated = changeNewYearConfiguration(saved.event, 'uncombine', { tableId: 52 }, actor);
  assert.deepEqual(separated.merges, []);
  assert.equal(separated.tableOccupancy[51], 4);
  assert.equal(separated.tableOccupancy[52], 2);
  assert.equal(separated.paidPeople, 6);
});

test('los grupos combinables respetan los sectores 50, 60 y 11/21/31/41', () => {
  for (const ids of [[60, 61], [11, 21, 31, 41]]) {
    const event = changeNewYearConfiguration(createNewYearEvent('hrc'), 'combine', { tableIds: ids }, actor);
    assert.deepEqual(event.merges, [ids]);
  }
  for (const ids of [[51, 61], [41, 42], [70, 71], [51, 51]]) {
    assert.throws(() => changeNewYearConfiguration(createNewYearEvent('hrc'), 'combine', { tableIds: ids }, actor));
  }
});

test('extender una combinación conserva el grupo existente completo', () => {
  const first = changeNewYearConfiguration(createNewYearEvent('hrc'), 'combine', { tableIds: [51, 52] }, actor);
  const expanded = changeNewYearConfiguration(first, 'combine', { tableIds: [52, 53] }, actor);
  assert.deepEqual(expanded.merges, [[51, 52, 53]]);
});

test('liberar una ubicación conserva el pago y habilita una nueva asignación', () => {
  const first = save(createNewYearEvent('hrc'), null, { status: 'paid' }, { tableId: 11 });
  const released = changeNewYearBooking(first.event, first.booking, 'release', { tableId: 11 }, actor, now);
  assert.equal(released.event.tableOccupancy[11], 0);
  assert.equal(released.event.paidPeople, 2);
  const assigned = changeNewYearBooking(released.event, released.booking, 'assign', { tableId: 21, count: 2 }, actor, now);
  assert.equal(assigned.event.tableOccupancy[21], 2);
});

test('cancelar libera cupo y ubicación y conserva el registro del pago', () => {
  const paid = save(createNewYearEvent('hrc'), null, { status: 'paid', paymentAmount: 250 }, { tableId: 11 });
  paid.booking.paymentReference = 'Referencia histórica';
  const cancelled = changeNewYearBooking(paid.event, paid.booking, 'setStatus', { status: 'cancelled' }, actor, now);
  assert.equal(cancelled.event.paidPeople, 0);
  assert.equal(cancelled.event.tableOccupancy[11], 0);
  assert.equal(cancelled.booking.paymentStatus, 'paid');
  assert.equal(cancelled.booking.paymentAmount, 250);
  assert.equal(cancelled.booking.paymentReference, 'Referencia histórica');
});

test('editar un cliente preserva autor y fecha de creación y protege asientos ya asignados', () => {
  const first = save(createNewYearEvent('hrc'), null, { status: 'paid' }, { tableId: 11 });
  const other = { uid: 'operator-2', name: 'Otro operador', role: 'user' };
  const updated = changeNewYearBooking(first.event, first.booking, 'saveBooking', { fields: fields({ status: 'paid', notes: 'Actualizado' }) }, other, new Date('2026-11-19T15:00:00Z'));
  assert.equal(updated.booking.createdBy, actor.uid);
  assert.equal(updated.booking.createdAt, now);
  assert.equal(updated.booking.updatedBy, other.uid);
  assert.equal(updated.booking.paymentVerifiedBy, actor.uid);
  assert.throws(() => save(first.event, first.booking, { status: 'paid', adults: 1 }), /Liberá los lugares/);
});

test('los datos y los platos por persona se validan al crear y editar', () => {
  const event = createNewYearEvent('hrc');
  for (const invalid of [{ adults: 0 }, { adults: -1 }, { adults: 1.5 }, { name: ' ' }, { mainCourses: ['bondiola', 'peceto', 'ojo-de-bife'] }, { mainCourses: ['otro'] }, { mainCourses: [null] }, { mainCourses: 'bondiola' }, { allergies: 'x'.repeat(1001) }, { paymentAmount: -1 }]) {
    assert.throws(() => save(event, null, invalid));
  }
  const first = save(event, null);
  assert.throws(() => save(first.event, first.booking, { mainCourses: ['otro'] }));
});

test('guarda los cinco platos por persona y completa elecciones pendientes sin inventar platos', () => {
  const courses = ['bondiola', 'peceto', 'ojo-de-bife', 'lasana-berenjenas', 'canelones-verdura'];
  const saved = save(createNewYearEvent('hrc'), null, { adults: 5, mainCourses: courses });
  assert.deepEqual(saved.booking.mainCourses, courses);
  const updated = save(saved.event, saved.booking, { adults: 6 });
  assert.deepEqual(updated.booking.mainCourses, [...courses, '']);
  assert.deepEqual(save(createNewYearEvent('hrc'), null).booking.mainCourses, ['', '']);
});

test('los registros anteriores sin platos se pueden editar, pagar y ubicar sin perder datos históricos', () => {
  const legacy = save(createNewYearEvent('hrc'), null);
  delete legacy.booking.mainCourses;
  legacy.booking.paymentReference = 'Referencia histórica';
  legacy.booking.drinksA = 2;
  const updated = save(legacy.event, legacy.booking, { status: 'paid' }, {});
  assert.deepEqual(updated.booking.mainCourses, ['', '']);
  assert.equal(updated.booking.paymentReference, 'Referencia histórica');
  assert.equal(updated.booking.drinksA, 2);
  const assigned = changeNewYearBooking(updated.event, updated.booking, 'assign', { tableId: 25, count: 2 }, actor, now);
  assert.equal(assigned.event.tableOccupancy[25], 2);
  assert.deepEqual(assigned.booking.mainCourses, ['', '']);
});

test('dos personas en una mesa de cuatro rechazan tres más y permiten asignar dos y repartir el resto', () => {
  const first = save(createNewYearEvent('hrc'), null, { status: 'paid' }, { tableId: 25 });
  const second = save(first.event, null, { adults: 3, status: 'paid' });
  const before = structuredClone(second);
  assert.throws(() => changeNewYearBooking(second.event, second.booking, 'assign', { tableId: 25, count: 3 }, actor, now), /quedan 2/);
  assert.deepEqual(second, before);
  const split = changeNewYearBooking(second.event, second.booking, 'assign', { tableId: 25, count: 2 }, actor, now);
  const rest = changeNewYearBooking(split.event, split.booking, 'assign', { tableId: 26, count: 1 }, actor, now);
  assert.equal(rest.event.tableOccupancy[25], 4);
  assert.equal(rest.event.tableOccupancy[26], 1);
});

test('nueve personas requieren más que una combinación de ocho y pueden distribuirse sin exceder capacidades', () => {
  const combined = changeNewYearConfiguration(createNewYearEvent('hrc'), 'combine', { tableIds: [51, 52] }, actor);
  const saved = save(combined, null, { adults: 9, status: 'paid' });
  assert.throws(() => changeNewYearBooking(saved.event, saved.booking, 'assign', { tableId: 51, count: 9 }, actor, now), /quedan 8/);
  const eight = changeNewYearBooking(saved.event, saved.booking, 'assign', { tableId: 51, count: 8 }, actor, now);
  const one = changeNewYearBooking(eight.event, eight.booking, 'assign', { tableId: 53, count: 1 }, actor, now);
  assert.deepEqual(one.booking.placements, [{tableId:51,count:4},{tableId:52,count:4},{tableId:53,count:1}]);
});

test('solo un administrador modifica el tope y nunca por debajo de lo pagado', () => {
  const paid = save(createNewYearEvent('hrc'), null, { status: 'paid' });
  assert.throws(() => changeNewYearConfiguration(paid.event, 'setCapacity', { capacity: 1 }, actor), /cubrir los lugares/);
  assert.throws(() => changeNewYearConfiguration(paid.event, 'setCapacity', { capacity: 176 }, { ...actor, role: 'user' }), /administrador/);
  assert.throws(() => changeNewYearConfiguration(paid.event, 'setCapacity', { capacity: 177 }, actor));
});
