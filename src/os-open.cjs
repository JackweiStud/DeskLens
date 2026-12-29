function isAvfoundationSupported(platform = process.platform) {
  return platform === 'darwin';
}

function getOpenCommand(target, platform = process.platform) {
  if (platform === 'darwin') {
    return { command: 'open', args: [target] };
  }
  if (platform === 'win32') {
    return { command: 'cmd', args: ['/c', 'start', '', target] };
  }
  return { command: 'xdg-open', args: [target] };
}

function getOpenFolderCommand(target, platform = process.platform) {
  if (platform === 'win32') {
    return { command: 'explorer', args: [target] };
  }
  return getOpenCommand(target, platform);
}

function openTarget(childProcess, target, { folder = false, platform = process.platform } = {}) {
  const spec = folder ? getOpenFolderCommand(target, platform) : getOpenCommand(target, platform);
  childProcess.spawn(spec.command, spec.args, {
    detached: true,
    stdio: 'ignore',
  }).unref();
  return spec;
}

module.exports = {
  getOpenCommand,
  getOpenFolderCommand,
  isAvfoundationSupported,
  openTarget,
};
