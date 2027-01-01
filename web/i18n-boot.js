(function () {
  try {
    var raw = String(localStorage.getItem('ai_studio_locale_v1') || '').trim().toLowerCase();
    var isEn = raw === 'en' || raw.indexOf('en-') === 0 || raw.indexOf('en_') === 0;
    if (!isEn) return;
    document.documentElement.lang = 'en';
    document.title = 'MESH · Multi-AI Collaborative Studio';
    var splash = document.getElementById('mesh-splash');
    if (splash) splash.setAttribute('aria-label', 'MESH Loading');
    var splashCn = document.getElementById('mesh-splash-cn');
    if (splashCn) splashCn.textContent = 'Multi-AI Collaborative Studio';
    var splashSub = document.getElementById('mesh-splash-sub');
    if (splashSub) splashSub.textContent = 'Connecting your multi-AI workspace…';
    var sidebar = document.getElementById('sidebar');
    if (sidebar) sidebar.setAttribute('aria-label', 'Project Navigation');
    var rail = document.getElementById('tools-rail');
    if (rail) rail.setAttribute('aria-label', 'Workspace Tools');
  } catch (e) {}
})();
