# Ostolosh.net

Статичний сайт на GitHub Pages: зміни в гілці `main` з’являються на [ostolosh.net](https://ostolosh.net) за хвилину-дві.

## Повідомлення абонентам

На [ostolosh.net/admin/](https://ostolosh.net/admin/) власник пише про аварію, планові роботи чи оголошення: вибирає села, за потреби вулиці, готові речення або пише своїми словами. Повідомлення йде у Viber-канал і стає банером угорі сайту.

Кнопка «Інтернет відновлено» стоїть під кожною аварією. Вона пише в канал, де саме відновлено й що було, і прибирає банер. Якщо відновили не всюди, банер залишається для решти місць.

| Файл | Що робить |
| --- | --- |
| `admin/index.html` | сторінка надсилання |
| `cloudflare/notify-worker.js` | сервіс `ostolosh-notify` у Cloudflare: публікує у Viber і зберігає повідомлення в базі D1 `ostolosh-notify` |
| `index.html`, блок Notices | банер на сайті. Якщо сервіс не відповідає, сайт працює без банера |

Банер про аварію зникає сам через 3 дні, якщо його забули закрити. Банер про роботи й оголошення зникає у вказаний час.

### Що має бути в Cloudflare

У [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages), розділ Settings, Variables and Secrets:

* `ostolosh-notify`: секрет `VIBER_TOKEN`, це маркер каналу. Він є у Viber: інформація про канал, «Інструменти розробника».
* `ostolosh-notify`: секрет `SESSION_KEY`, випадковий рядок від 32 знаків. Якщо його змінити, на всіх пристроях доведеться увійти знову.
* `sveltia-cms-auth` (вхід через GitHub): у змінній `ALLOWED_DOMAINS` має бути `ostolosh.net`.

Маркер і ключ не можна додавати в цей репозиторій: він публічний.

### Як змінити

* **Інший канал:** посилання `viberUrl` і кнопка `viberBtn` в `index.html`, новий `VIBER_TOKEN` у Cloudflare.
* **Інша спільнота:** посилання `talkUrl` і кнопка `talkBtn` в `index.html`. Сервіс туди нічого не надсилає.
* **Вулиці:** список `STREETS` в `admin/index.html`, назви через кому. Назву, якої немає в списку, можна вписати й на самій сторінці: наступного разу вона буде серед кнопок.
* **Готові речення:** список `PHRASES` в `admin/index.html`.
* **Нове село:** список `VILLAGES` в `index.html`, така сама назва серед сіл і в `STREETS` в `admin/index.html`.
* **Дати доступ ще комусь:** додати номер облікового запису GitHub в `ADMINS` у `cloudflare/notify-worker.js`. Номер показує `https://api.github.com/users/ім’я`.
* **Оновити код сервісу:** у Cloudflare відкрити `ostolosh-notify`, Edit code, вставити вміст `cloudflare/notify-worker.js` і натиснути Deploy. Секрети й база залишаться.
