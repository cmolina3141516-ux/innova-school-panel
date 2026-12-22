# Nova School AI Tutors

Landing page y panel administrativo para ofrecer los profesores IA de Nova School by Virtual Planet.

## Cómo probar

Para ver solo la landing, puedes abrir `index.html` directamente en Chrome.

Para usar el panel admin en local (con Firestore de Nova School), inicia el servidor:

```powershell
npm start
```

Luego abre:

```text
http://localhost:3000/admin.html
```

## Despliegue (Google Cloud Run)

Desde el 2026-12-10 el panel corre en Cloud Run (servicio `panel-profesores`, proyecto `nova-school-f4f9c`) y guarda todo en
Firestore (`datos.js`): los códigos en `tutor_access_codes` (la misma colección que leen los profesores), los pedidos en
`panel_tiendanube_orders` y la conexión con la tienda en `panel_integrations`. En Cloud Run no necesita clave; en local,
`FIRESTORE_PROJECT_ID` y `FIRESTORE_CREDENTIALS_PATH`. Publicar con `bash scripts/publicar.sh`. Supabase y Render se retiraron
el 2026-12-19.

## Enlace de Tiendanube

Edita `app.js` y reemplaza:

```js
const STORE_URL = "https://TU-TIENDANUBE.com/productos/profesores-ia-nova-school";
```

por el enlace real de tu producto, coleccion o pagina de pago en Tiendanube.

## Venta automática por Tiendanube

Cuando un pedido del producto de los profesores (id `357172769`, variante «Profesor») queda pagado, el panel crea
un código por profesor y por unidad, con 30 días de vigencia, y le envía al comprador un correo con un botón que
entra directo a cada profesor. Código en `tiendanube.js`.

Configuración (una sola vez):

1. (Hecho) Las colecciones de Firestore se crean solas.
2. Crear una app propia en partners.tiendanube.com (separada de la de Saber 11), distribución «Para sus clientes», con permiso de leer pedidos:
   - URL de redirección: `https://panel-profesores-605963376380.us-central1.run.app/api/tiendanube/instalar`
   - Avisos de privacidad: `https://panel-profesores-605963376380.us-central1.run.app/api/webhooks/tiendanube/privacidad/store-redact`,
     `.../customers-redact` y `.../customers-data-request`.
3. Variables en Render: `TIENDANUBE_APP_ID`, `TIENDANUBE_APP_SECRET`, `APP_URL=https://panel-profesores-605963376380.us-central1.run.app`,
   `RESEND_API_KEY`, `MAIL_FROM` (por ejemplo `Virtual Planet <profesores@vplanet.co>`, de un dominio verificado en
   Resend). `TIENDANUBE_CONTACT_EMAIL` (el correo de contacto de la app). Opcionales: `MAIL_BCC` (copia oculta), `MAIL_REPLY_TO`, `TIENDANUBE_ACCESS_DAYS` (30).
4. Instalar la app en la tienda: Tiendanube redirige a `/api/tiendanube/instalar`, que guarda el token y registra el
   aviso de pedido pagado.

Pedidos sin correo enviado: en Firestore, colección `panel_tiendanube_orders`, los que no tienen `emailed_at`.

## Profesores incluidos

- Profesor Julián: Física y Matemáticas.
- Profesor Andrés: Ciencias Naturales y Química.
- Profesor Felipe: Tecnología, Programación y Robótica.
- Profesor Mateo: Lectura Crítica y Filosofía.
- Miss Emily: English and French Teacher.
- Profesora Laura: Ciencias Sociales.
