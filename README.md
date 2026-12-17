# Hashtag · Sistema de Gift Cards

Node.js + SQLite. Una sola app: panel web + API + base de datos (archivo `data/giftcards.db`).

## Instalación en el VPS (Node 18+)
```bash
cd /var/www/giftcards        # donde subas la carpeta
npm install --omit=dev
cp .env.example .env         # editá las claves y SESSION_SECRET
npm start                    # prueba en http://IP:3000
```
Dejarlo corriendo siempre con PM2:
```bash
npm i -g pm2
NODE_ENV=production pm2 start server.js --name giftcards
pm2 save && pm2 startup
```

## HTTPS (obligatorio: hay claves de acceso)
Poné nginx delante con certificado (Let's Encrypt) apuntando a `localhost:3000`, por ejemplo en `giftcards.tudominio.com`:
```nginx
location / { proxy_pass http://127.0.0.1:3000; proxy_set_header X-Forwarded-For $remote_addr; proxy_set_header X-Forwarded-Proto $scheme; }
```

## Uso
- Clave **ADMIN**: genera, lista y anula tarjetas, y canjea.
- Clave **STAFF** (para los locales): solo verifica y canjea.
- Cada gift card se carga también como **cupón de monto fijo, 1 uso** en Tienda Nube con el mismo código.
  Al usarse en la web, descontar el saldo en el panel (Verificar / Canjear, dónde: Web).

## Backup
Copiá periódicamente `data/giftcards.db` (ej. cron diario: `sqlite3 data/giftcards.db ".backup 'backup.db'"`).
