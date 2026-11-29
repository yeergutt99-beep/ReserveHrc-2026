const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onDocumentCreated, onDocumentDeleted } = require('firebase-functions/v2/firestore');
const logger = require('firebase-functions/logger');
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { FieldValue, Timestamp, getFirestore } = require('firebase-admin/firestore');
const nodemailer = require('nodemailer');
const { dailyDigestEmail } = require('./daily-digest');
const {
  RESERVATION_TIME_ZONE,
  dateStringInTimeZone,
  expirationForReservation,
  isReservationExpired
} = require('./reservation-time');
const {
  humanAlertEmail,
  humanAlertRecipients,
  isAlertDueForReminder,
  timestampToDate
} = require('./human-alerts');
const { recursivelyDeleteConversation } = require('./conversation-cleanup');
const {
  NEW_YEAR_EVENT_ID,
  NEW_YEAR_EXPIRES_AT,
  NewYearError,
  createNewYearEvent,
  changeNewYearBooking,
  changeNewYearConfiguration
} = require('./new-year');

initializeApp();
const auth = getAuth();
const db = getFirestore();

function toDateString(date) {
  return dateStringInTimeZone(date);
}

async function getUserContext(uid) {
  const snapshot = await db.collection('users').doc(uid).get();
  if (!snapshot.exists) {
    throw new HttpsError('failed-precondition', 'El usuario no existe en /users.');
  }
  return snapshot.data();
}

exports.updateNewYearEvent = onCall({ region: 'us-central1' }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Debes iniciar sesión.');
  const requester = await getUserContext(request.auth.uid);
  if (!['admin', 'user'].includes(requester.role) || !/^[A-Za-z0-9_-]{1,100}$/.test(requester.companyId || '')) {
    throw new HttpsError('permission-denied', 'Esta operación es exclusiva del equipo del restaurante.');
  }
  const now = new Date();
  if (now >= NEW_YEAR_EXPIRES_AT) {
    throw new HttpsError('failed-precondition', 'La gestión de Año Nuevo finalizó el 2 de enero de 2027.');
  }
  const payload = request.data || {};
  const bookingActions = ['saveBooking', 'setStatus', 'assign', 'release', 'checkIn', 'completePayment', 'deleteBooking'];
  const configurationActions = ['setCapacity', 'combine', 'uncombine'];
  const isBookingAction = bookingActions.includes(payload.action);
  if (!isBookingAction && !configurationActions.includes(payload.action)) {
    throw new HttpsError('invalid-argument', 'La operación no es válida.');
  }
  if (typeof payload.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(payload.requestId)) {
    throw new HttpsError('invalid-argument', 'La solicitud no tiene un identificador válido.');
  }
  if (isBookingAction && (typeof payload.bookingId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(payload.bookingId))) {
    throw new HttpsError('invalid-argument', 'El identificador del cliente no es válido.');
  }
  const actor = {
    uid: request.auth.uid,
    name: String(requester.displayName || requester.email || 'Equipo').slice(0, 120),
    role: requester.role
  };
  const eventRef = db.collection('companies').doc(requester.companyId).collection('newYearEvents').doc(NEW_YEAR_EVENT_ID);
  try {
    return await db.runTransaction(async (transaction) => {
      const eventSnapshot = await transaction.get(eventRef);
      const event = eventSnapshot.exists ? eventSnapshot.data() : createNewYearEvent(requester.companyId);
      let nextEvent;
      let bookingVersion;
      if (isBookingAction) {
        const bookingRef = eventRef.collection('bookings').doc(payload.bookingId);
        const bookingSnapshot = await transaction.get(bookingRef);
        const previous = bookingSnapshot.exists ? bookingSnapshot.data() : null;
        if (payload.action === 'deleteBooking' && !previous) {
          return { bookingId: payload.bookingId, bookingVersion: null, revision: event.revision };
        }
        if (previous?.lastRequestId === payload.requestId) {
          return { bookingId: payload.bookingId, bookingVersion: previous.version, revision: event.revision };
        }
        if (!Number.isInteger(payload.expectedVersion) || payload.expectedVersion !== (previous?.version || 0)) {
          throw new HttpsError('failed-precondition', 'Otra persona actualizó este cliente. Volvé a abrirlo para trabajar con los datos actuales.');
        }
        const result = changeNewYearBooking(event, previous, payload.action, payload, actor, now);
        nextEvent = result.event;
        bookingVersion = result.booking?.version;
        if (result.booking) transaction.set(bookingRef, { ...result.booking, lastRequestId: payload.requestId });
        else transaction.delete(bookingRef);
      } else {
        if (event.lastConfigurationRequestId === payload.requestId) return { revision: event.revision };
        if (!Number.isInteger(payload.expectedRevision) || payload.expectedRevision !== event.revision) {
          throw new HttpsError('failed-precondition', 'El plano cambió mientras lo editabas. Volvé a seleccionar las mesas.');
        }
        nextEvent = changeNewYearConfiguration(event, payload.action, payload, actor);
        nextEvent.lastConfigurationRequestId = payload.requestId;
      }
      transaction.set(eventRef, {
        ...nextEvent,
        createdAt: event.createdAt || now,
        updatedAt: now,
        updatedBy: actor.uid,
        updatedByName: actor.name
      });
      return { revision: nextEvent.revision, bookingId: payload.bookingId || null, bookingVersion: bookingVersion || null };
    });
  } catch (error) {
    if (error instanceof NewYearError) throw new HttpsError(error.code, error.message);
    throw error;
  }
});

exports.createUserByAdmin = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Debes iniciar sesión.');
  }

  const requester = await getUserContext(request.auth.uid);
  if (requester.role !== 'admin') {
    throw new HttpsError('permission-denied', 'Solo el admin puede crear usuarios.');
  }

  const { email, password, displayName, role = 'user' } = request.data;
  if (!email || !password || !displayName) {
    throw new HttpsError('invalid-argument', 'Faltan datos obligatorios.');
  }

  const userRecord = await auth.createUser({
    email,
    password,
    displayName
  });

  await db.collection('users').doc(userRecord.uid).set({
    companyId: requester.companyId,
    role,
    email,
    displayName,
    createdAt: FieldValue.serverTimestamp()
  });

  return { uid: userRecord.uid };
});

exports.sendDailyReservationsDigest = onSchedule(
  { schedule: '0 15 * * *', timeZone: 'America/Argentina/Buenos_Aires' },
  async () => {
    const today = new Date();
    const todayStr = toDateString(today);
    const future = new Date(today);
    future.setDate(future.getDate() + 20);
    const futureLimit = toDateString(future);

    const [todayQuery, bigGroupsQuery] = await Promise.all([
      db.collectionGroup('reservations').where('date', '==', todayStr).get(),
      db
        .collectionGroup('reservations')
        .where('date', '>=', todayStr)
        .where('date', '<=', futureLimit)
        .where('peopleCount', '>', 15)
        .get()
    ]);

    const todayReservations = todayQuery.docs.map((doc) => doc.data());
    const largeReservations = bigGroupsQuery.docs.map((doc) => doc.data());

    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: false,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    });

    const email = dailyDigestEmail({
      todayStr,
      todayReservations,
      largeReservations
    });

    await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to: process.env.DIGEST_TO,
      subject: email.subject,
      text: email.text,
      html: email.html
    });

    logger.info('Resumen diario enviado.', {
      reservations: todayReservations.length,
      alerts: largeReservations.length
    });
  }
);

exports.cleanupExpiredReservations = onSchedule(
  { schedule: 'every 60 minutes', timeZone: RESERVATION_TIME_ZONE },
  async () => {
    const now = new Date();
    const localDate = dateStringInTimeZone(now);
    const snapshot = await db
      .collectionGroup('reservations')
      .where('date', '<=', localDate)
      .get();

    let batch = db.batch();
    let pendingWrites = 0;
    let deletedReservations = 0;
    let invalidReservations = 0;

    for (const reservationDocument of snapshot.docs) {
      const reservation = reservationDocument.data();
      const expiration = expirationForReservation(reservation);

      if (!expiration) {
        invalidReservations += 1;
        logger.warn('Reserva omitida de la limpieza por fecha u hora inválida.', {
          path: reservationDocument.ref.path,
          date: reservation.date,
          time: reservation.time
        });
        continue;
      }

      if (!isReservationExpired(reservation, now)) continue;

      batch.delete(reservationDocument.ref);
      pendingWrites += 1;
      deletedReservations += 1;

      if (pendingWrites === 450) {
        await batch.commit();
        batch = db.batch();
        pendingWrites = 0;
      }
    }

    if (pendingWrites > 0) await batch.commit();

    logger.info('Limpieza automática de reservas completada.', {
      checkedReservations: snapshot.size,
      deletedReservations,
      invalidReservations,
      cutoff: now.toISOString()
    });
  }
);

function createMailTransporter() {
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: false,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });
}

function humanAlertRecipientsForEnvironment() {
  return humanAlertRecipients(process.env.HUMAN_ALERT_TO).join(',');
}

exports.sendHumanAlertEmail = onDocumentCreated(
  {
    document: 'companies/{companyId}/humanAlerts/{alertId}',
    retry: true
  },
  async (event) => {
    const alert = event.data?.data();
    if (!alert) return;
    const now = new Date();
    const claimed = await db.runTransaction(async (transaction) => {
      const freshSnapshot = await transaction.get(event.data.ref);
      const freshAlert = freshSnapshot.data();
      if (!freshAlert || freshAlert.immediateEmailSentAt) return false;
      const claimedAt = timestampToDate(freshAlert.immediateEmailClaimedAt);
      if (claimedAt && now.getTime() - claimedAt.getTime() < 15 * 60 * 1000) {
        return false;
      }
      transaction.update(event.data.ref, {
        immediateEmailClaimedAt: Timestamp.fromDate(now)
      });
      return true;
    });
    if (!claimed) return;

    try {
      const email = humanAlertEmail(alert);
      await createMailTransporter().sendMail({
        from: process.env.SMTP_FROM,
        to: humanAlertRecipientsForEnvironment(),
        subject: email.subject,
        text: email.text
      });
      await event.data.ref.update({
        immediateEmailSentAt: FieldValue.serverTimestamp(),
        immediateEmailClaimedAt: FieldValue.delete()
      });
      logger.info('Alerta humana enviada por correo.', {
        companyId: event.params.companyId,
        alertId: event.params.alertId
      });
    } catch (error) {
      await event.data.ref.update({
        immediateEmailClaimedAt: FieldValue.delete()
      });
      throw error;
    }
  }
);

exports.cleanupDeletedSofiaConversationMessages = onDocumentDeleted(
  {
    document: 'companies/{companyId}/sofiaConversations/{senderId}',
    retry: true
  },
  async (event) => {
    await recursivelyDeleteConversation(db, event.data?.ref);
    logger.info('Historial de conversacion eliminado por inactividad.', {
      companyId: event.params.companyId,
      senderId: event.params.senderId
    });
  }
);

exports.sendPendingHumanAlertReminders = onSchedule(
  { schedule: 'every 60 minutes', timeZone: RESERVATION_TIME_ZONE },
  async () => {
    const companyIds = (process.env.ALERT_COMPANY_IDS || 'hrc-ushuaia')
      .split(',')
      .map((companyId) => companyId.trim())
      .filter(Boolean);
    const now = new Date();
    let remindersSent = 0;

    for (const companyId of companyIds) {
      const alertsSnapshot = await db
        .collection('companies')
        .doc(companyId)
        .collection('humanAlerts')
        .where('reminderSent', '==', false)
        .get();

      for (const alertDocument of alertsSnapshot.docs) {
        const alert = alertDocument.data();
        if (!isAlertDueForReminder(alert, now)) continue;

        const claimed = await db.runTransaction(async (transaction) => {
          const freshSnapshot = await transaction.get(alertDocument.ref);
          const freshAlert = freshSnapshot.data();
          if (!isAlertDueForReminder(freshAlert, now)) return false;
          const claimedAt = timestampToDate(freshAlert.reminderClaimedAt);
          if (claimedAt && now.getTime() - claimedAt.getTime() < 15 * 60 * 1000) {
            return false;
          }
          transaction.update(alertDocument.ref, {
            reminderClaimedAt: Timestamp.fromDate(now)
          });
          return true;
        });
        if (!claimed) continue;

        try {
          const email = humanAlertEmail(alert, { reminder: true });
          await createMailTransporter().sendMail({
            from: process.env.SMTP_FROM,
            to: humanAlertRecipientsForEnvironment(),
            subject: email.subject,
            text: email.text
          });
          await alertDocument.ref.update({
            reminderSent: true,
            reminderSentAt: FieldValue.serverTimestamp(),
            reminderClaimedAt: FieldValue.delete()
          });
          remindersSent += 1;
        } catch (error) {
          await alertDocument.ref.update({
            reminderClaimedAt: FieldValue.delete()
          });
          throw error;
        }
      }
    }

    logger.info('Revisión de recordatorios humanos completada.', {
      companies: companyIds.length,
      remindersSent
    });
  }
);

exports.updateHumanAlertStatus = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Debes iniciar sesión.');
  }
  const requester = await getUserContext(request.auth.uid);
  const alertId = String(request.data.alertId || '').trim();
  const status = String(request.data.status || '').trim();
  if (!alertId || !['in_progress', 'resolved'].includes(status)) {
    throw new HttpsError('invalid-argument', 'Alerta o estado inválido.');
  }

  const company = db.collection('companies').doc(requester.companyId);
  const alertRef = company.collection('humanAlerts').doc(alertId);
  await db.runTransaction(async (transaction) => {
    const alertSnapshot = await transaction.get(alertRef);
    if (!alertSnapshot.exists) {
      throw new HttpsError('not-found', 'La alerta no existe.');
    }
    const alert = alertSnapshot.data();
    const now = FieldValue.serverTimestamp();
    const changes = {
      status,
      updatedAt: now,
      updatedBy: request.auth.uid
    };
    if (status === 'in_progress') {
      changes.takenAt = now;
      changes.takenBy = request.auth.uid;
    } else {
      changes.resolvedAt = now;
      changes.resolvedBy = request.auth.uid;
      if (alert.senderId) {
        transaction.set(
          company.collection('sofiaConversations').doc(alert.senderId),
          {
            paused: false,
            activeAlertId: FieldValue.delete(),
            handoffReason: FieldValue.delete(),
            resumedAt: now,
            updatedAt: now
          },
          { merge: true }
        );
      }
    }
    transaction.update(alertRef, changes);
  });
  return { status };
});

exports.setSofiaEnabled = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Debes iniciar sesión.');
  }
  const requester = await getUserContext(request.auth.uid);
  if (requester.role !== 'admin') {
    throw new HttpsError('permission-denied', 'Solo un administrador puede apagar a Sofía.');
  }
  if (typeof request.data.enabled !== 'boolean') {
    throw new HttpsError('invalid-argument', 'El estado de Sofía debe ser verdadero o falso.');
  }
  await db
    .collection('companies')
    .doc(requester.companyId)
    .collection('settings')
    .doc('sofia')
    .set(
      {
        enabled: request.data.enabled,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: request.auth.uid
      },
      { merge: true }
    );
  return { enabled: request.data.enabled };
});
