# Exclusión de Barber Demo en Railway

La variable de servicio `RUNTIME_EXCLUDED_BUSINESS_IDS` en `salon-ai` de producción admite identificadores de negocio separados por comas. Para el piloto, configurarla con el identificador de Barber Demo y mantenerla en el servicio para que persista entre despliegues.

El filtro abarca el ingreso y el procesamiento automático de WhatsApp e Instagram, el chat interno, las operaciones de reserva pública, las campañas, los recordatorios y la postventa. Las colas y filtros de canal conservan su alcance para los demás negocios.

Para Barber Demo, el CRM de Railway también bloquea las escrituras de turnos, caja y configuración que se superponen con Fly. Las consultas de categorías, medios y configuración de pagos devuelven los registros existentes sin crear valores predeterminados.

Activar la variable una vez que el filtro y el bloqueo de escrituras superpuestas del CRM estén desplegados. Verificar la revisión de las réplicas y volver a consultar los trabajos de Barber Demo en la base compartida. Resolver los estados en curso o inciertos antes de habilitar escrituras en Fly y dejar los pendientes en sus colas.

La suite local de exclusión se ejecuta con `npm run test:barber-pilot-exclusions`.
