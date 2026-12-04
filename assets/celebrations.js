(function () {
  const colors = ['#8e44c7', '#ffbf47', '#1a7f37', '#e74c3c', '#3498db'];

  function confetti(target, count) {
    const host = target || document.body;
    const local = host !== document.body;
    const layer = document.createElement('div');
    const height = local ? Math.max(host.clientHeight, 48) : window.innerHeight;
    layer.className = 'dw-confetti' + (local ? ' dw-confetti-local' : '');
    if (local) host.classList.add('dw-confetti-host');

    for (let i = 0; i < (count || (local ? 18 : 54)); i++) {
      const piece = document.createElement('i');
      piece.className = 'dw-confetti-piece';
      piece.style.setProperty('--left', Math.random() * 100 + '%');
      piece.style.setProperty('--dx', Math.round((Math.random() - .5) * (local ? 70 : 180)) + 'px');
      piece.style.setProperty('--fall', height + Math.random() * (local ? 40 : 180) + 'px');
      piece.style.setProperty('--rotate', Math.round(360 + Math.random() * 900) + 'deg');
      piece.style.setProperty('--duration', 1.1 + Math.random() * 1.4 + 's');
      piece.style.setProperty('--delay', Math.random() * .2 + 's');
      piece.style.setProperty('--color', colors[Math.floor(Math.random() * colors.length)]);
      piece.style.setProperty('--size', 5 + Math.random() * 7 + 'px');
      layer.appendChild(piece);
    }

    host.appendChild(layer);
    setTimeout(() => layer.remove(), 3000);
  }

  function celebrate(teamName) {
    if (document.querySelector('.dw-winner-overlay')) return;

    const overlay = document.createElement('div');
    const card = document.createElement('section');
    const heading = document.createElement('h1');
    const message = document.createElement('p');
    const close = document.createElement('button');

    overlay.className = 'dw-winner-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Winning team');
    card.className = 'dw-winner-card';
    heading.textContent = (teamName || 'A team') + ' Won!';
    message.textContent = 'Congratulations on solving the case first!';
    close.type = 'button';
    close.textContent = 'Continue';
    close.addEventListener('click', () => overlay.remove());
    card.append(heading, message, close);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    confetti(document.body, 110);
    close.focus();
  }

  window.DWEffects = { confetti, celebrate };
})();
