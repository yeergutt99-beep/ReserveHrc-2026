# HRC Reserve

Panel de reservas de Hard Rock Cafe Ushuaia construido con Firebase Authentication, Firestore, Cloud Functions y Hosting.

## Funciones principales

- Acceso del equipo con Firebase Authentication.
- Agenda en tiempo real sobre `companies/{companyId}/reservations`.
- Panel de shows consumido directamente por Sofía.
- Panel de alertas humanas con estados Pendiente, En atención y Resuelta.
- Botón administrativo para apagar o encender globalmente a Sofía.
- Correo inmediato de derivación y un único recordatorio al superar 24 horas pendiente.
- Alta y edición de reservas.
- Eliminación manual disponible para administradores, con confirmación.
- Búsqueda por nombre, contacto u observaciones.
- Vista diaria o de todas las próximas reservas.
- Identificación de reservas manuales y originadas por Sofía/WhatsApp.
- Creación de usuarios desde el panel de administración.
- Pestaña interna de Año Nuevo con pagos, clientes, plano, mesas compartidas, combinaciones y exportación CSV.
- Resumen diario por correo.
- Limpieza automática cada hora: elimina una reserva cuando ya pasaron 24 horas desde su fecha y hora.

Las alertas humanas son independientes del resumen diario de reservas de las 15:00. Usan las
mismas variables SMTP. Opcionalmente, `HUMAN_ALERT_TO` permite configurar destinatarios
separados por comas y `ALERT_COMPANY_IDS` define las empresas revisadas por el recordatorio.

## Año Nuevo 2026

El módulo usa `companies/{companyId}/newYearEvents/new-year-2026` y su subcolección
`bookings`. Solo los roles `admin` y `user` de la empresa pueden leerlo. Todas las
modificaciones pasan por `updateNewYearEvent`, que valida versiones, cupo y lugares
en una transacción. El tope inicial es de 176 cubiertos y el administrador puede
reducirlo. Los pendientes no descuentan cupo y la cancelación conserva el pago
registrado. El 2 de enero de 2027 a las 00:00 de Ushuaia se oculta la pestaña y se
cierran las modificaciones. Los registros permanecen guardados para el equipo.

Cada persona tiene un `mainCourses` por posición en su reserva: `bondiola`,
`peceto`, `ojo-de-bife`, `lasana-berenjenas` o `canelones-verdura`. El valor vacío
significa plato por confirmar; los clientes anteriores aparecen así hasta que el
equipo cargue su elección. No se solicitan bebidas ni comprobantes. El gráfico de
cocina cuenta reservas confirmadas (pago completo o parcial) por defecto, permite
ver pendientes o todas las reservas activas y excluye cancelados. La búsqueda de
clientes no altera esos totales. Los clientes con pago completo o parcial pueden
recibir lugares. Los grupos se pueden distribuir en varias mesas; cada mesa
física conserva el límite de cuatro personas.

El estado `partial` (Pago parcial) requiere un monto abonado positivo y conserva
la moneda elegida. `paymentAmount` registra el total abonado hasta el momento;
al recibir otro pago el equipo actualiza ese importe. Los pagos parciales reservan
cupo y permiten asignar mesa; el contador Confirmados (`paidPeople`) incluye los
lugares con pago completo o parcial. Los pendientes sin pago quedan en seguimiento.
El gráfico de cocina permite consultarlos por separado y la exportación incluye
el estado y el monto. Cancelar conserva el registro del pago parcial.

El total se calcula en USD: adultos × 125 + menores × 80. Se resta el total
abonado en USD para obtener el saldo y los excedentes se muestran por separado.
Para pagos en otra moneda, el equipo registra el equivalente abonado en USD;
sin ese dato el saldo queda por calcular. Los registros pagados sin monto previo
no reciben un importe inventado. Los cálculos también se validan en Functions.
Eliminar reserva requiere confirmación en el panel y elimina el documento junto
con la actualización de cupo y ocupación en una misma transacción.

La pestaña Recepción dentro de Año Nuevo utiliza las mismas reservas y el mismo
plano de Gestión. Permite buscar por nombre o contacto, consultar ubicación y
saldo, registrar el saldo recibido en USD con confirmación humana y marcar o
deshacer llegadas. Las llegadas requieren pago completo y todos los lugares
asignados. El mapa distingue asignados de ingresados; cada mesa muestra
ingresaron/asignados y se actualiza con las suscripciones existentes. Al tocar una
mesa se filtran sus reservas y al elegir un cliente se resalta su ubicación.
Para completar pagos en otra moneda se usa Editar y su equivalente en USD.

## Modelo de reserva

```json
{
  "companyId": "hrc-ushuaia",
  "name": "Nombre del cliente",
  "peopleCount": 4,
  "date": "2026-07-21",
  "time": "20:30",
  "contact": "+54 9 2901 ...",
  "comments": "Observaciones",
  "source": "manual",
  "expiresAt": "Timestamp: fecha/hora de reserva + 24 h"
}
```

Los documentos anteriores que no tengan `expiresAt` también son eliminados correctamente: la función programada calcula el vencimiento usando `date` y `time`.

## Desarrollo y validación

```bash
cd functions
npm install
npm run check
npm test
```

Para validar el proyecto completo con Firebase CLI:

```bash
firebase emulators:exec --only firestore "npm --prefix functions test"
```

## Despliegue

```bash
firebase deploy --only hosting,firestore:rules,firestore:indexes,functions
```

El proyecto Firebase configurado es `hrc-reserve` y la región de Functions existente es `us-central1`.
