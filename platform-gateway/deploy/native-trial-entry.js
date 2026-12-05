// Machine-local entry installed by the WD trial setup. The main panel keeps its own session.
(function () {
  if (typeof hostMajor !== 'number' || !hostMajor || !['43731','43733'].includes(location.port)) return;
  const entering = location.port === '43731';
  const link = document.createElement('button');
  link.type = 'button';
  link.id = 'wd-trial-entry';
  link.className = 'quiet';
  link.textContent = entering ? 'WD 平台试用' : '原工作台';
  link.onclick = function () {
    const base = 'http://127.0.0.1:' + (entering ? '43733' : '43731');
    location.assign(base + '/panel?host=' + hostMajor + (cepProof ? '#cep=' + encodeURIComponent(cepProof) : ''));
  };
  document.querySelector('header').appendChild(link);
}());
