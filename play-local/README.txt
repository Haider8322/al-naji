لعبة النجاة — تشغيل محلي مع قفل مؤشر حقيقي (Pointer Lock)
=========================================================

لماذا؟
  الموقع المنشور (al-naji.sandboxes.club) يشغّل اللعبة داخل إطار محمي
  (sandbox allow-scripts allow-forms allow-popups) بدون allow-pointer-lock،
  فالمتصفح يرفض طلب قفل المؤشر هناك → مؤشر الماوس يبقى ظاهراً ويصل لحد الشاشة.
  الحل الحقيقي: تشغيل اللعبة على http://localhost (سياق آمن يسمح بقفل المؤشر).

طريقة اللعب:
  1) اضغط مرتين على: Play al-naji.bat
  2) ستفتح نافذة سوداء (لا تسكّرها) + المتصفح على http://localhost:8765/
  3) ادخل العالم → المؤشر يختفي، والنظر بالماوس بلا حدود، Esc للإيقاف.

ملاحظات:
  - يحتاج Node.js مثبت (موجود عندك).
  - لإيقاف السيرفر: سكّر النافذة السوداء أو Ctrl+C.
  - al-naji-offline.html: نسخة ملف واحد لكل شيء (بدون سيرفر) للرفع على أي
    استضافة ثابتة عادية (GitHub Pages / Netlify / Neocities) — على localhost أو
    أي استضافة غير محمية بقفل مؤشر يعمل طبيعي.
  - build_offline.js: يعيد بناء al-naji-offline.html من survival-game/index.html
    (شغّله بـ: node build_offline.js).
