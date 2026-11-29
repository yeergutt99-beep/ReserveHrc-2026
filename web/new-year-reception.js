export function createNewYearReceptionController({ balanceFor, moneyUsd, groupFor, groupLabel, assignedPlaces, dateLabel, onSelectionChange, onCompletePayment, onCheckIn, onEdit, onLocate }) {
  const $ = (id) => document.getElementById(id);
  const dialog = $('nyReceptionPaymentDialog');
  const labels = { pending: 'Pendiente de pago', partial: 'Pago parcial', paid: 'Pagado', cancelled: 'Cancelada' };
  const normal = (value) => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const state = { bookings: [], event: {}, busy: false, ready: false, selected: '', table: null, query: '', payment: null, generation: 0, message: '', error: false };
  const buttons = new Map();
  const selected = () => state.bookings.find((booking) => booking.id === state.selected);
  const groupPlaces = (booking, members) => (booking.placements || []).filter((placement) => members.includes(placement.tableId)).reduce((sum, placement) => sum + placement.count, 0);

  function visibleBookings() {
    const members = state.table === null ? null : groupFor(state.table);
    return state.bookings.filter((booking) => normal(`${booking.name} ${booking.contact}`).includes(normal(state.query)) && (!members || groupPlaces(booking, members) > 0))
      .sort((a, b) => Number(a.status === 'cancelled') - Number(b.status === 'cancelled') || Number(a.arrived === true) - Number(b.arrived === true) || a.name.localeCompare(b.name, 'es'));
  }

  function arrivalsByTable() {
    const counts = {};
    for (const booking of state.bookings) if (booking.arrived && booking.status !== 'cancelled') {
      for (const placement of booking.placements || []) counts[placement.tableId] = (counts[placement.tableId] || 0) + placement.count;
    }
    return counts;
  }

  function selectedTableIds() {
    const ids = new Set(state.table === null ? [] : groupFor(state.table));
    for (const placement of selected()?.placements || []) groupFor(placement.tableId).forEach((id) => ids.add(id));
    return ids;
  }

  function showMessage(text = '', error = false) {
    state.message = text;
    state.error = error;
    $('nyReceptionMessage').textContent = text;
    $('nyReceptionMessage').classList.toggle('hidden', !text);
    $('nyReceptionMessage').classList.toggle('form-message--error', error);
  }

  function draw() {
    const visible = visibleBookings();
    if (!visible.some((booking) => booking.id === state.selected)) {
      state.selected = visible[0]?.id || '';
      state.message = '';
    }
    const active = state.bookings.filter((booking) => booking.status !== 'cancelled');
    const arrived = active.filter((booking) => booking.arrived);
    const arrivedPeople = arrived.reduce((sum, booking) => sum + booking.peopleCount, 0);
    $('nyReceptionCount').textContent = `${arrived.length} de ${active.length} reservas recibidas · ${arrivedPeople} personas ingresaron`;
    $('nyReceptionSearch').disabled = !state.ready || state.busy;
    $('nyReceptionResultsCount').textContent = `${visible.length} reservas`;
    $('nyReceptionClearTable').classList.toggle('hidden', state.table === null);
    $('nyReceptionClearTable').disabled = state.busy;
    $('nyReceptionTableFilter').textContent = state.table === null ? '' : `Reservas en ${groupLabel(groupFor(state.table)).toLowerCase()}`;
    $('nyReceptionTableFilter').classList.toggle('hidden', state.table === null);
    const wanted = new Set(visible.map((booking) => booking.id));
    for (const [id, button] of buttons) if (!wanted.has(id)) { button.remove(); buttons.delete(id); }
    visible.forEach((booking, index) => {
      let button = buttons.get(booking.id);
      if (!button) {
        button = document.createElement('button');
        button.type = 'button';
        button.className = 'new-year-reception-result';
        button.dataset.receptionBooking = booking.id;
        const name = document.createElement('strong');
        const location = document.createElement('span');
        const status = document.createElement('span');
        button.append(name, location, status);
        button.addEventListener('click', () => {
          if (state.busy) return;
          state.selected = booking.id;
          state.message = '';
          draw();
          onSelectionChange();
        });
        buttons.set(booking.id, button);
      }
      const balance = balanceFor(booking);
      const groups = [...new Set((booking.placements || []).map((placement) => groupFor(placement.tableId)[0]))];
      button.children[0].textContent = booking.name;
      button.children[1].textContent = `${booking.peopleCount} personas · ${groups.length ? groups.map((id) => groupLabel(groupFor(id))).join(' / ') : 'Por ubicar'}`;
      button.children[2].textContent = booking.arrived ? 'Ya ingresó' : `${labels[booking.status]}${balance.balanceDueUsd > 0 && booking.status !== 'cancelled' ? ` · saldo ${moneyUsd(balance.balanceDueUsd)}` : ''}`;
      button.dataset.arrived = booking.arrived === true;
      button.disabled = state.busy;
      button.setAttribute('aria-pressed', String(booking.id === state.selected));
      if ($('nyReceptionResults').children[index] !== button) $('nyReceptionResults').insertBefore(button, $('nyReceptionResults').children[index] || null);
    });
    $('nyReceptionEmpty').classList.toggle('hidden', visible.length > 0);
    $('nyReceptionEmpty').textContent = state.bookings.length ? 'No hay coincidencias. Probá otro nombre, contacto o mesa.' : 'No hay reservas cargadas. Podés agregarlas desde Gestión.';
    const booking = selected();
    $('newYearReceptionContent').querySelector('.new-year-reception-layout').classList.toggle('new-year-reception-layout--empty', !booking);
    $('nyReceptionDetail').classList.toggle('hidden', !booking);
    $('nyReceptionConfirmPayment').disabled = state.busy;
    $('nyReceptionConfirmPayment').textContent = state.busy ? 'Guardando…' : 'Registrar pago completo';
    const counts = arrivalsByTable();
    const ids = [...selectedTableIds()];
    $('nyReceptionTableSummary').textContent = ids.length ? `${ids.map((id) => `Mesa ${id}: ${counts[id] || 0} ingresaron / ${state.event.tableOccupancy?.[id] || 0} asignados`).join(' · ')}` : 'Seleccioná un cliente o una mesa para ver su ubicación.';
    if (!booking) return;
    const balance = balanceFor(booking);
    const assigned = assignedPlaces(booking);
    const groups = [...new Set((booking.placements || []).map((placement) => groupFor(placement.tableId)[0]))];
    $('nyReceptionName').textContent = booking.name;
    $('nyReceptionContact').textContent = booking.contact || 'Contacto sin registrar';
    $('nyReceptionStatus').textContent = labels[booking.status] || booking.status;
    $('nyReceptionStatus').className = `status-badge new-year-status--${booking.status}`;
    $('nyReceptionLocation').textContent = groups.length ? groups.map((id) => groupLabel(groupFor(id))).join(' / ') : 'Por ubicar';
    $('nyReceptionParty').textContent = `${booking.adults} adultos · ${booking.children} menores · ${assigned} de ${booking.peopleCount} lugares asignados`;
    $('nyReceptionPeople').textContent = booking.peopleCount;
    $('nyReceptionTotal').textContent = moneyUsd(balance.totalAmountUsd);
    $('nyReceptionPaid').textContent = balance.paymentAmountUsd === null ? 'Sin registrar' : moneyUsd(balance.paymentAmountUsd);
    $('nyReceptionBalance').textContent = balance.balanceDueUsd === null ? 'Por calcular' : moneyUsd(balance.balanceDueUsd);
    $('nyReceptionNotes').textContent = [`Alergias: ${booking.allergies || 'Sin información registrada.'}`, booking.notes && `Observaciones: ${booking.notes}`, balance.overpaymentUsd > 0 && `Excedente abonado: ${moneyUsd(balance.overpaymentUsd)}.`].filter(Boolean).join(' ');
    const cancelled = booking.status === 'cancelled';
    const canComplete = !cancelled && balance.balanceDueUsd !== null && (balance.balanceDueUsd > 0 ? booking.paymentCurrency === 'USD' : booking.status !== 'paid');
    $('nyReceptionPay').classList.toggle('hidden', !canComplete);
    $('nyReceptionPay').textContent = balance.balanceDueUsd === 0 ? 'Confirmar pago completo' : 'Registrar saldo abonado (USD)';
    $('nyReceptionPay').disabled = state.busy;
    $('nyReceptionArrive').disabled = state.busy || booking.arrived || cancelled || booking.status !== 'paid' || balance.balanceDueUsd !== 0 || assigned !== booking.peopleCount;
    $('nyReceptionArrive').textContent = booking.arrived ? 'Llegada registrada' : 'Marcar llegada';
    $('nyReceptionHint').textContent = cancelled ? 'Esta reserva está cancelada.' : booking.arrived ? `Llegada registrada${booking.arrivedAt ? ` el ${dateLabel(booking.arrivedAt)}` : ''}.${assigned < booking.peopleCount ? ` Faltan ${booking.peopleCount - assigned} lugares por ubicar.` : ''}` : balance.balanceDueUsd === null ? 'Completá los datos del pago desde Editar reserva.' : balance.balanceDueUsd > 0 && booking.paymentCurrency !== 'USD' ? 'Actualizá el pago y su equivalente en USD desde Editar reserva.' : booking.status !== 'paid' || balance.balanceDueUsd > 0 ? 'Registrá y verificá el pago completo antes de marcar la llegada.' : assigned !== booking.peopleCount ? 'Asigná los lugares que faltan antes de marcar la llegada.' : 'Pago completo y ubicación asignada.';
    $('nyReceptionUndo').classList.toggle('hidden', !booking.arrived);
    $('nyReceptionUndo').disabled = state.busy;
    $('nyReceptionLocate').classList.toggle('hidden', cancelled || booking.status === 'pending' || assigned === booking.peopleCount);
    $('nyReceptionLocate').disabled = state.busy;
    $('nyReceptionShowFloor').classList.toggle('hidden', assigned === 0);
    $('nyReceptionShowFloor').disabled = state.busy;
    $('nyReceptionEdit').disabled = state.busy;
    showMessage(state.message, state.error);
  }

  async function checkIn(arrived) {
    const booking = selected();
    if (!booking || state.busy) return;
    const generation = state.generation;
    showMessage();
    try {
      const result = await onCheckIn(booking, arrived);
      if (result && generation === state.generation && state.selected === booking.id) {
        showMessage(arrived ? 'Llegada registrada.' : 'La reserva vuelve a estar por ingresar.');
        $('nyReceptionSearch').focus({ preventScroll: true });
        $('nyReceptionSearch').select();
      }
    } catch (error) { if (generation === state.generation) showMessage(error.message || 'No se pudo registrar la llegada.', true); }
  }

  $('nyReceptionSearch').addEventListener('input', () => { state.query = $('nyReceptionSearch').value; state.table = null; state.message = ''; draw(); onSelectionChange(); });
  $('nyReceptionClearTable').addEventListener('click', () => { state.table = null; draw(); onSelectionChange(); });
  $('nyReceptionEdit').addEventListener('click', () => { if (selected() && !state.busy) onEdit(selected()); });
  $('nyReceptionLocate').addEventListener('click', () => { if (selected() && !state.busy) onLocate(selected()); });
  $('nyReceptionShowFloor').addEventListener('click', () => document.getElementById('newYearFloorTitle').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }));
  $('nyReceptionArrive').addEventListener('click', () => checkIn(true));
  $('nyReceptionUndo').addEventListener('click', () => checkIn(false));
  $('nyReceptionPay').addEventListener('click', () => {
    const booking = selected();
    if (!booking || state.busy) return;
    const balance = balanceFor(booking);
    state.payment = { ...booking, receivedAmountUsd: balance.balanceDueUsd, requestId: crypto.randomUUID() };
    $('nyReceptionPaymentDescription').textContent = `${booking.name} · ${booking.peopleCount} personas`;
    $('nyReceptionPaymentAmount').textContent = balance.balanceDueUsd > 0 ? `Saldo recibido a registrar: ${moneyUsd(balance.balanceDueUsd)}` : 'Saldo cubierto. Se confirmará el pago completo registrado.';
    $('nyReceptionPaymentVerified').checked = false;
    $('nyReceptionPaymentError').classList.add('hidden');
    dialog.showModal();
    $('nyReceptionPaymentVerified').focus();
  });
  for (const id of ['nyReceptionClosePayment', 'nyReceptionCancelPayment']) $(id).addEventListener('click', () => { if (!state.busy) dialog.close(); });
  dialog.addEventListener('cancel', (event) => { if (state.busy) event.preventDefault(); });
  $('nyReceptionPaymentForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const booking = state.payment;
    if (!booking || state.busy || !$('nyReceptionPaymentVerified').checked) return;
    const generation = state.generation;
    $('nyReceptionPaymentError').classList.add('hidden');
    try {
      const result = await onCompletePayment(booking, { receivedAmountUsd: booking.receivedAmountUsd, paymentVerified: true, requestId: booking.requestId });
      if (result && generation === state.generation) { dialog.close(); state.payment = null; showMessage('Pago completo registrado.'); }
    } catch (error) {
      if (generation !== state.generation) return;
      $('nyReceptionPaymentError').textContent = error.message || 'No se pudo registrar el pago.';
      $('nyReceptionPaymentError').classList.remove('hidden');
    }
  });

  return {
    render({ bookings, event, busy, ready }) { Object.assign(state, { bookings, event, busy, ready }); draw(); },
    selectTable(id) { if (!state.busy) { state.table = groupFor(id)[0]; state.query = ''; $('nyReceptionSearch').value = ''; state.message = ''; draw(); onSelectionChange(); } },
    arrivalsByTable,
    selectedTableIds,
    closePayment() { if (dialog.open) dialog.close(); },
    reset() {
      state.generation += 1;
      Object.assign(state, { bookings: [], event: {}, busy: false, ready: false, selected: '', table: null, query: '', payment: null, message: '', error: false });
      if (dialog.open) dialog.close();
      buttons.clear();
      $('nyReceptionSearch').value = '';
      $('nyReceptionResults').replaceChildren();
      $('nyReceptionPaymentDescription').textContent = '';
      $('nyReceptionPaymentAmount').textContent = '';
      $('nyReceptionPaymentError').textContent = '';
      $('nyReceptionPaymentVerified').checked = false;
      for (const id of ['nyReceptionName','nyReceptionContact','nyReceptionLocation','nyReceptionParty','nyReceptionNotes','nyReceptionTableSummary','nyReceptionTotal','nyReceptionPaid','nyReceptionBalance','nyReceptionPeople','nyReceptionStatus','nyReceptionHint']) $(id).textContent = '';
      showMessage();
      draw();
    }
  };
}
