FROM node:22-alpine

# su-exec: erlaubt dem Entrypoint, nach dem chown von root auf node zu wechseln.
# tzdata: ohne die Zonendaten ignoriert Alpine TZ=Europe/Berlin und rechnet in UTC —
# dann käme der Geburtstagsgruß zur falschen Stunde.
RUN apk add --no-cache su-exec tzdata

WORKDIR /app

# Erst nur die Manifeste kopieren -> Layer-Cache bleibt bei Code-Änderungen erhalten
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

# Alle Module im Wurzelverzeichnis per Glob — eine handgepflegte Liste hat schon
# einmal ein neues Modul (clip-feed.js) vergessen, der Container startete dann nicht.
# Tests liegen in test/ und landen so nicht im Image.
# commands.json kommt als Fallback mit ins Image: beim ersten Start wird sie
# nach data/ (Volume) kopiert, danach ist nur noch die Kopie relevant.
COPY *.js ai-wortliste.txt commands.json ./
COPY public ./public
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# Kein "USER node" hier: der Entrypoint startet als root, korrigiert die
# Rechte des gemounteten data/-Verzeichnisses und wechselt dann selbst per
# su-exec auf den unprivilegierten node-User.
ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "index.js"]
