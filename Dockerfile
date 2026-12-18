# HomeFix – תמונת Docker לפריסה (Node 24 LTS, בלי תלויות חיצוניות)
FROM node:24-alpine

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    HOMEFIX_DB_FILE=/data/homefix.db

WORKDIR /app

# מעתיקים רק את מה שצריך להרצה (בלי tests ובלי נתונים מקומיים)
COPY package.json ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY data/seed.json ./data/seed.json

# אייקוני ה-PWA לא נשמרים במאגר (PNG בינארי) — מייצרים אותם בבנייה
# תיקיית נתונים ל-volume המתמשך, בבעלות המשתמש הלא-root של התמונה
RUN node scripts/generate-icons.js \
  && mkdir -p /data && chown -R node:node /app /data
USER node

VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
