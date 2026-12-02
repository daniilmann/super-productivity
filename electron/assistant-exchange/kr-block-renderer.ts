(() => {
  const { plannerKrBlock: port } = window as Window & {
    plannerKrBlock?: import('./kr-block-preload').KrBlockRendererPort;
  };
  const section = document.querySelector('section');
  const header = document.querySelector('header');
  const empty = document.querySelector('p');
  const list = document.querySelector('ul');
  const close = document.querySelector('button');
  if (!port || !section || !header || !empty || !list || !close) return;

  let current = '';
  let overlay = false;
  const clip = (offset: number): void => {
    section.style.top = `-${String(offset)}px`;
  };
  port.draw((ticket, content, offset) => {
    current = ticket;
    overlay = content.overlay;
    section.dataset.kind = content.kind;
    section.style.height =
      content.height === undefined ? '' : `${String(content.height)}px`;
    header.hidden = content.kind !== 'journal';
    close.hidden = !overlay;
    empty.hidden = content.rows.length > 0;
    list.replaceChildren(
      ...content.rows.map(({ value, detail }) => {
        const row = document.createElement('li');
        const text = document.createElement('span');
        text.textContent = value;
        const meta = document.createElement('small');
        meta.textContent = detail;
        row.append(text, meta);
        return row;
      }),
    );
    section.scrollTop = 0;
    clip(offset);
    if (overlay) close.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (current === ticket) port.action(ticket, 'painted');
      });
    });
  });
  port.offset((ticket, offset) => {
    if (ticket === current) clip(offset);
  });
  close.addEventListener('click', (event) => {
    if (event.isTrusted && overlay) port.action(current, 'dismiss');
  });
  document.addEventListener('keydown', (event) => {
    if (event.isTrusted && overlay && event.key === 'Escape')
      port.action(current, 'dismiss');
  });
  document.addEventListener(
    'wheel',
    (event) => {
      if (!event.isTrusted || overlay || !current) return;
      if (
        section.scrollHeight > section.clientHeight &&
        section.dataset.kind === 'journal' &&
        (event.deltaY < 0
          ? section.scrollTop > 0
          : section.scrollTop + section.clientHeight < section.scrollHeight)
      )
        return;
      event.preventDefault();
      port.action(current, {
        kind: 'wheel',
        x: event.clientX,
        y: event.clientY,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
      });
    },
    { passive: false },
  );
})();
