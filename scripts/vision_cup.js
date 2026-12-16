// A synthetic camera for check_vision.py. Only the media source is replaced:
// sampling, JPEG encoding, the speech meter, selection and rendering stay real.
(() => {
  const table = document.createElement('canvas');
  table.width = 640;
  table.height = 480;
  const pen = table.getContext('2d');
  function paint(visible) {
    pen.fillStyle = '#cedbdc';
    pen.fillRect(0, 0, 640, 480);
    pen.fillStyle = '#af8968';
    pen.fillRect(0, 310, 640, 170);
    if (!visible) return;
    pen.beginPath();
    pen.strokeStyle = pen.fillStyle = '#e34220';
    pen.lineWidth = 22;
    pen.arc(382, 276, 51, 0, Math.PI * 2);
    pen.stroke();
    pen.beginPath();
    pen.roundRect(200, 190, 186, 180, [4, 4, 30, 30]);
    pen.fill();
    pen.beginPath();
    pen.ellipse(293, 190, 91, 17, 0, 0, Math.PI * 2);
    pen.fillStyle = '#fff4d8';
    pen.fill();
  }

  // Read a patch inside the red cup, above the tabletop. Allow for JPEG and YUV rounding.
  const patch = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  function hasCup(source) {
    patch.drawImage(source, 245, 260, 20, 20, 0, 0, 20, 20);
    const pixels = patch.getImageData(0, 0, 20, 20).data;
    let redMinusGreen = 0;
    for (let i = 0; i < pixels.length; i += 4) redMinusGreen += pixels[i] - pixels[i + 1];
    return redMinusGreen / 400 > 80;
  }

  const queries = [];
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (message, ...rest) {
    if (message.type === 'query') queries.push(message.query);
    return post.call(this, message, ...rest);
  };
  window.scene = { visible: false, paused: false, hasCup, queries };
  window.testCamera = () => {
    paint(false);
    const stream = table.captureStream(20);
    const track = stream.getVideoTracks()[0];
    const timer = setInterval(() => {
      if (track.readyState === 'ended') clearInterval(timer);
      else if (!scene.paused) paint(scene.visible);
    }, 50);
    return stream;
  };
})();
