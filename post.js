// 용어 설명: 눌러서도 열리게 하고, 화면 밖으로 나가지 않게 위치를 맞춘다
(function () {
  document.querySelectorAll('.term').forEach(function (term) {
    var tip = term.querySelector('.tip');
    function place() {
      tip.style.left = '0px';
      var r = tip.getBoundingClientRect(), pad = 12, vw = document.documentElement.clientWidth;
      if (!r.width) return;
      if (r.right > vw - pad) tip.style.left = (vw - pad - r.right) + 'px';
      r = tip.getBoundingClientRect();
      if (r.left < pad) tip.style.left = (parseFloat(tip.style.left) + pad - r.left) + 'px';
    }
    term.addEventListener('mouseenter', place);
    term.addEventListener('focus', place);
    term.addEventListener('click', function (e) { e.stopPropagation(); term.classList.toggle('open'); place(); });
    document.addEventListener('click', function () { term.classList.remove('open'); });
  });
})();
// 이미지 클릭 확대: 다시 클릭하거나 Esc 로 닫는다
(function () {
  var overlay = null;
  function close() { if (overlay) { overlay.remove(); overlay = null; document.body.style.overflow = ''; } }
  document.querySelectorAll('.post-body figure img').forEach(function (img) {
    img.addEventListener('click', function () {
      overlay = document.createElement('div');
      overlay.className = 'zoom-overlay';
      var big = document.createElement('img');
      big.src = img.src; big.alt = img.alt;
      overlay.appendChild(big);
      overlay.addEventListener('click', close);
      document.body.appendChild(overlay);
      document.body.style.overflow = 'hidden';
    });
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
})();
