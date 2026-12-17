const net = require('node:net');
const path = require('node:path');

// Increment only when the private CLI <-> daemon wire contract changes.
const identity = Object.freeze({ root: path.resolve(__dirname, '..'), version: 2 });
const matches = peer => peer?.root === identity.root && peer.version === identity.version;
const mismatch = 'WH Browser daemon mismatch. Stop the previous daemon from its original installation before switching.';

function probe(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let data = '';
    socket.setTimeout(3000, () => socket.destroy(new Error('WH Browser daemon ping timed out')));
    socket.once('connect', () => socket.write('{"method":"ping"}\n'));
    socket.on('data', chunk => { data += chunk; });
    socket.once('end', () => {
      try {
        const reply = JSON.parse(data);
        if (reply?.ok && matches(reply)) return resolve(true);
      } catch { /* Legacy and malformed replies cannot prove compatibility. */ }
      reject(new Error(mismatch));
    });
    socket.once('error', error => {
      if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) resolve(false);
      else reject(error);
    });
  });
}

module.exports = { identity, matches, mismatch, probe };
