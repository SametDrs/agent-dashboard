import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const tile = 16;
const width = 240;
const characterTop = 80;
const looks = {
  'p-claude': { shirt: '#d97757', hair: '#51352a', skin: '#f1c9a5', cut: 'wave' },
  'p-codex': { shirt: '#10a37f', hair: '#302b29', skin: '#f1c9a5', cut: 'short' },
  'p-agy': { shirt: '#4285f4', hair: '#563a28', skin: '#f1c9a5', cut: 'bob' },
  a1: { shirt: '#b88b4f', hair: '#362b27', skin: '#c58b67', cut: 'short' },
  a2: { shirt: '#9d667e', hair: '#704532', skin: '#efc39c', cut: 'bob' },
  a3: { shirt: '#688855', hair: '#332a28', skin: '#ad755a', cut: 'wave' },
  a4: { shirt: '#687a9b', hair: '#9a643d', skin: '#e5ae85', cut: 'wave' },
  a5: { shirt: '#ab6951', hair: '#484041', skin: '#d99c72', cut: 'bob' },
  a6: { shirt: '#7f778e', hair: '#795235', skin: '#f1c9a5', cut: 'short' },
};
const extrasTop = characterTop + 32 * Object.keys(looks).length;
const height = extrasTop + 48;
const pixels = Buffer.alloc(width * height * 4);
const sprites = {};
const characters = {};

function brush({ x, y, w, h }) {
  return (left, top, sw, sh, color) => {
    if (left < 0 || top < 0 || left + sw > w || top + sh > h) {
      throw new RangeError(`Drawing outside atlas region at ${x},${y}`);
    }
    const [r, g, b, a = 255] = Buffer.from(color.slice(1), 'hex');
    for (let py = y + top; py < y + top + sh; py++) {
      for (let px = x + left; px < x + left + sw; px++) {
        const index = (py * width + px) * 4;
        pixels[index] = r;
        pixels[index + 1] = g;
        pixels[index + 2] = b;
        pixels[index + 3] = a;
      }
    }
  };
}

function sprite(name, x, y, w, h, paint) {
  const rect = { x, y, w, h };
  sprites[name] = rect;
  paint(brush(rect));
}

// Floor paints repeat every 16 px in both directions, so neighbouring tiles join without a seam.
const warmWood = {
  boards: ['#93623f', '#8a5a3b', '#986641', '#8e5e3d'], line: '#805234', joint: '#815337',
  hiA: '#9d6b47', hiB: '#946343', specA: '#8a593a', specB: '#845637', hiC: '#996743',
};
const darkWood = {
  boards: ['#6f4730', '#664029', '#74492f', '#6a432c'], line: '#583826', joint: '#5a3a29',
  hiA: '#7b5036', hiB: '#74492f', specA: '#5f3d2b', specB: '#583826', hiC: '#7a4f35',
};

function wood(r, pal) {
  const joints = [12, 4, 15, 7];
  for (let i = 0; i < pal.boards.length; i++) {
    const y = i * 4;
    r(0, y, 16, 4, pal.boards[i]);
    r(0, y, 16, 1, pal.line);
    r(joints[i], y + 1, 1, 3, pal.joint);
  }
  r(1, 1, 7, 1, pal.hiA);
  r(6, 6, 8, 1, pal.hiB);
  r(3, 10, 3, 1, pal.specA);
  r(4, 11, 1, 1, pal.specB);
  r(9, 13, 6, 1, pal.hiC);
}

function tileFloor(r) {
  for (let ty = 0; ty < 2; ty++) {
    for (let tx = 0; tx < 2; tx++) {
      const left = tx * 8;
      const top = ty * 8;
      const light = (tx + ty) % 2 === 0;
      r(left, top, 8, 8, '#cdbb97');
      r(left + 1, top + 1, 7, 7, light ? '#eadfc3' : '#e2d5b6');
      r(left + 1, top + 1, 6, 1, light ? '#f3ead2' : '#ebdfc2');
      r(left + 1, top + 7, 7, 1, light ? '#dccfae' : '#d6c8a6');
      r(left + 3, top + 3, 2, 1, light ? '#e2d6b9' : '#dacca9');
    }
  }
}

function carpet(r) {
  r(0, 0, 16, 16, '#5f7d5b');
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      if ((x + y * 2) % 4 === 0) r(x, y, 1, 1, '#688763');
      if ((x * 3 + y) % 8 === 5) r(x, y, 1, 1, '#53704f');
    }
  }
  r(2, 3, 2, 1, '#7a9a72');
  r(10, 7, 3, 1, '#7a9a72');
  r(5, 12, 2, 1, '#486246');
  r(13, 1, 2, 1, '#486246');
}

sprite('floor', 0, 0, 16, 16, r => wood(r, warmWood));

const cream = {
  base: '#c9b48a', top: '#e4ce9e', line: '#d6bf92', specA: '#c2aa81', specB: '#d1bb91',
  rail: '#dbbe8d', dado: '#a3835d', foot: '#846547',
};
const sage = {
  base: '#a3b08a', top: '#c3cfa4', line: '#b4c096', specA: '#98a680', specB: '#aebb94',
  rail: '#bdc79d', dado: '#7b8a68', foot: '#5f6c51',
};

function wall(r, pal = cream) {
  r(0, 0, 16, 16, pal.base);
  r(0, 0, 16, 2, pal.top);
  r(0, 2, 16, 1, pal.line);
  r(3, 6, 2, 1, pal.specA);
  r(11, 9, 2, 1, pal.specB);
  r(0, 12, 16, 1, pal.rail);
  r(0, 13, 16, 2, pal.dado);
  r(0, 15, 16, 1, pal.foot);
}

function brickWall(r) {
  r(0, 0, 16, 16, '#c78a6c');
  r(0, 0, 16, 2, '#dba282');
  r(0, 2, 16, 10, '#e0c1a4');
  for (const [y, shift] of [[3, 0], [6, 4], [9, 0]]) {
    for (let x = shift; x < shift + 16; x += 8) {
      const left = x % 16;
      for (const [from, width] of left + 7 <= 16 ? [[left, 7]] : [[left, 16 - left], [0, left - 9]]) {
        r(from, y, width, 2, '#b4694f');
        r(from, y, width, 1, '#c27a5d');
      }
    }
  }
  r(0, 12, 16, 1, '#dbbe8d');
  r(0, 13, 16, 2, '#8f5a44');
  r(0, 15, 16, 1, '#6e4533');
}

sprite('wall', 16, 0, 16, 16, wall);
sprite('window', 32, 0, 16, 16, r => {
  wall(r);
  r(1, 2, 14, 10, '#695138');
  r(2, 3, 12, 8, '#9cc8d6');
  r(2, 3, 12, 1, '#819eae');
  r(3, 6, 4, 1, '#cde3de');
  r(4, 5, 2, 1, '#cde3de');
  r(10, 9, 4, 2, '#7a9d87');
  r(12, 8, 2, 1, '#7a9d87');
  r(7, 3, 1, 8, '#8b6a49');
  r(1, 11, 14, 1, '#d2a975');
  r(0, 12, 16, 1, '#806041');
});

function deskSlab(r, phase7) {
  r(2, 12, 28, 4, '#49302245');
  r(2, 9, 3, 6, '#5a3a24');
  r(25, 9, 5, 6, '#5a3a24');
  r(26, 11, 3, 3, '#92603a');
  r(1, 2, 30, 11, '#5a3a24');
  r(0, 3, 32, 8, '#b07a4a');
  r(2, 2, 28, 2, '#c98e58');
  r(0, 10, 32, 1, '#d09a64');
  r(2, 11, 28, 1, '#8f5e37');
  r(8, 5, 6, 1, '#ba8350');
  r(22, 8, 6, 1, '#a46c41');
  if (phase7) {
    r(12, 8, 8, 2, '#584d42');
    r(13, 8, 6, 1, '#c0b29a');
  } else {
    r(23, 5, 4, 4, '#4f3a2a');
    r(24, 5, 3, 3, '#ece4d2');
    r(25, 6, 1, 1, '#7a5a3e');
    r(27, 6, 1, 2, '#ece4d2');
  }
  r(3, 6, 3, 3, '#e0c99b');
  r(4, 6, 2, 1, '#6b4c36');
  r(6, 7, 1, 1, '#d1b183');
}

sprite('desk', 48, 0, 32, 16, r => deskSlab(r, true));

sprite('chair', 80, 0, 16, 16, r => {
  r(3, 12, 10, 2, '#49302250');
  r(7, 10, 2, 5, '#443733');
  r(4, 14, 8, 1, '#443733');
  r(3, 4, 10, 8, '#3f4640');
  r(4, 4, 8, 6, '#677c65');
  r(5, 4, 6, 1, '#86977a');
  r(2, 7, 2, 4, '#564637');
  r(12, 7, 2, 4, '#564637');
  r(3, 11, 10, 2, '#506351');
  r(4, 12, 8, 1, '#6f866c');
});

function monitor(r, on) {
  r(4, 0, 8, 7, '#393333');
  r(3, 1, 10, 5, '#393333');
  r(4, 1, 8, 4, on ? '#7da6ae' : '#4e5661');
  r(5, 2, 3, 1, on ? '#c5e0d0' : '#66727a');
  if (on) {
    r(5, 3, 5, 1, '#a3c9c2');
    r(10, 5, 1, 1, '#b3ab79');
  }
  r(7, 7, 2, 1, '#3d3634');
  r(5, 8, 6, 1, '#423a37');
}

sprite('monitorOn', 96, 0, 16, 16, r => monitor(r, true));
sprite('monitorOff', 112, 0, 16, 16, r => monitor(r, false));

sprite('plant', 128, 0, 16, 16, r => {
  r(4, 13, 10, 2, '#49302250');
  r(5, 9, 7, 3, '#8d4f38');
  r(6, 12, 5, 2, '#8d4f38');
  r(5, 9, 7, 1, '#d09369');
  r(6, 10, 3, 3, '#b97555');
  r(7, 3, 2, 6, '#426344');
  r(4, 2, 3, 4, '#72894d');
  r(3, 4, 4, 2, '#526e43');
  r(6, 5, 6, 3, '#3e623f');
  r(9, 2, 3, 3, '#799052');
  r(10, 1, 2, 2, '#9ca866');
  r(10, 6, 4, 2, '#607f48');
  r(8, 3, 1, 3, '#8e9f5c');
});

sprite('sofa', 144, 0, 32, 16, r => {
  r(3, 13, 27, 3, '#49302255');
  r(3, 12, 2, 3, '#563c34');
  r(27, 12, 2, 3, '#563c34');
  r(2, 1, 28, 13, '#304c55');
  r(3, 1, 26, 5, '#5b8994');
  r(4, 1, 24, 1, '#76a0a3');
  r(4, 7, 24, 5, '#4b7484');
  r(4, 7, 11, 1, '#67949c');
  r(16, 7, 12, 1, '#67949c');
  r(15, 7, 1, 5, '#426775');
  r(1, 5, 3, 8, '#45656d');
  r(28, 5, 3, 8, '#45656d');
  r(1, 5, 3, 1, '#72989a');
  r(28, 5, 3, 1, '#72989a');
  r(6, 4, 5, 5, '#a87549');
  r(6, 4, 4, 3, '#cea06d');
  r(23, 4, 4, 4, '#d8bc8e');
  r(24, 5, 2, 1, '#e9cfa4');
});

sprite('table', 176, 0, 16, 16, r => {
  r(2, 11, 12, 3, '#49302260');
  r(3, 9, 2, 5, '#593b2c');
  r(11, 9, 2, 5, '#593b2c');
  r(1, 3, 14, 7, '#785035');
  r(2, 2, 12, 7, '#b38053');
  r(3, 2, 10, 1, '#d19b64');
  r(4, 4, 5, 3, '#84907a');
  r(5, 6, 4, 1, '#d7c39e');
  r(11, 4, 2, 2, '#ead2a6');
  r(10, 5, 1, 1, '#ead2a6');
});

sprite('door', 192, 0, 16, 16, r => {
  wall(r);
  r(1, 0, 14, 16, '#5e544a');
  r(2, 1, 12, 15, '#8c7f71');
  r(3, 4, 10, 12, '#b4a498');
  r(4, 5, 3, 10, '#c9baaa');
  r(8, 5, 3, 10, '#a7988e');
  r(7, 4, 1, 11, '#5e544a');
  r(6, 1, 4, 2, '#423b38');
  r(7, 1, 2, 1, '#dbb467');
  r(3, 15, 10, 1, '#d0b591');
});

sprite('bubble', 208, 0, 16, 16, r => {
  r(1, 2, 14, 10, '#604739');
  r(0, 4, 16, 6, '#604739');
  r(2, 3, 12, 8, '#fff0cd');
  r(1, 4, 14, 6, '#fff0cd');
  r(5, 11, 4, 2, '#604739');
  r(5, 12, 2, 2, '#604739');
  r(6, 10, 2, 2, '#fff0cd');
  for (const x of [4, 7, 10]) r(x, 6, 2, 2, '#93613e');
});

sprite('markError', 224, 0, 16, 16, r => {
  r(4, 1, 8, 12, '#683735');
  r(2, 3, 12, 8, '#683735');
  r(4, 2, 8, 10, '#b1574e');
  r(3, 4, 10, 6, '#b1574e');
  r(7, 4, 2, 4, '#fff0cd');
  r(7, 9, 2, 1, '#fff0cd');
});

sprite('rug', 0, 16, 80, 64, r => {
  for (let y = 4; y < 62; y += 3) {
    r(1, y, 4, 1, '#c19a77');
    r(75, y, 4, 1, '#c19a77');
  }
  r(4, 2, 72, 60, '#703f47');
  r(5, 3, 70, 58, '#9a5660');
  r(9, 7, 62, 50, '#bf866e');
  r(10, 8, 60, 48, '#844851');
  r(13, 11, 54, 42, '#9a5660');
  for (let x = 12; x < 71; x += 5) {
    r(x, 5, 2, 1, '#d3a37d');
    r(x, 58, 2, 1, '#d3a37d');
  }
  for (let y = 10; y < 55; y += 4) {
    r(7, y, 1, 2, '#d3a37d');
    r(72, y, 1, 2, '#d3a37d');
  }
  for (let y = 18; y <= 46; y += 14) {
    for (let x = 20; x <= 60; x += 10) {
      r(x, y - 2, 2, 5, '#ae6970');
      r(x - 1, y, 4, 1, '#ba7878');
    }
  }
});

// Atlas v2 furniture. Rotations are clockwise; each sprite is the footprint size at that rotation.
function shifted(r, dx, dy) {
  return (left, top, w, h, color) => r(left + dx, top + dy, w, h, color);
}

function mirrored(r, width) {
  return (left, top, w, h, color) => r(width - left - w, top, w, h, color);
}

// The sitter faces `dir`; the backrest is on the opposite side.
function seatChair(r, dir) {
  r(3, 12, 10, 2, '#49302250');
  r(4, 13, 2, 2, '#443733');
  r(10, 13, 2, 2, '#443733');
  r(3, 4, 10, 9, '#3f4640');
  r(4, 5, 8, 7, '#677c65');
  r(5, 5, 6, 1, '#86977a');
  if (dir === 'down') {
    r(3, 2, 10, 4, '#3f4640');
    r(4, 3, 8, 2, '#506351');
    r(5, 3, 6, 1, '#6f866c');
  } else if (dir === 'up') {
    r(3, 11, 10, 4, '#3f4640');
    r(4, 12, 8, 2, '#506351');
    r(5, 12, 6, 1, '#6f866c');
  } else if (dir === 'right') {
    r(2, 3, 4, 10, '#3f4640');
    r(3, 4, 2, 8, '#506351');
    r(3, 4, 1, 7, '#6f866c');
  } else {
    r(10, 3, 4, 10, '#3f4640');
    r(11, 4, 2, 8, '#506351');
    r(11, 4, 1, 7, '#6f866c');
  }
}

// Desk seen along its long axis (16 px wide, 32 px tall): top and front edge only.
function deskStrip(r) {
  r(2, 27, 12, 4, '#49302245');
  r(1, 21, 3, 8, '#5a3a24');
  r(12, 21, 3, 8, '#5a3a24');
  r(1, 1, 14, 24, '#5a3a24');
  r(0, 2, 16, 21, '#b07a4a');
  r(2, 1, 12, 2, '#c98e58');
  r(0, 22, 16, 1, '#d09a64');
  r(2, 23, 12, 1, '#8f5e37');
  r(4, 7, 1, 6, '#ba8350');
  r(11, 15, 1, 5, '#a46c41');
  r(9, 12, 4, 4, '#4f3a2a');
  r(10, 12, 3, 3, '#ece4d2');
  r(11, 13, 1, 1, '#7a5a3e');
  r(3, 16, 4, 3, '#e0c99b');
  r(4, 17, 2, 1, '#6b4c36');
}

sprite('desk0', 0, extrasTop, 32, 32, r => {
  deskSlab(r, false);
  seatChair(shifted(r, 0, 16), 'up');
});
sprite('desk90', 32, extrasTop, 32, 32, r => {
  seatChair(r, 'right');
  deskStrip(shifted(r, 16, 0));
});
sprite('desk180', 64, extrasTop, 32, 32, r => {
  seatChair(shifted(r, 16, 0), 'down');
  deskSlab(shifted(r, 0, 16), false);
});
sprite('desk270', 96, extrasTop, 32, 32, r => {
  deskStrip(r);
  seatChair(shifted(r, 16, 16), 'left');
});

function sofaFromBehind(r) {
  r(3, 13, 27, 3, '#49302255');
  r(3, 12, 2, 3, '#563c34');
  r(27, 12, 2, 3, '#563c34');
  r(1, 2, 3, 11, '#45656d');
  r(28, 2, 3, 11, '#45656d');
  r(1, 2, 3, 1, '#72989a');
  r(28, 2, 3, 1, '#72989a');
  r(4, 0, 24, 6, '#4b7484');
  r(4, 0, 24, 1, '#67949c');
  r(15, 0, 1, 6, '#426775');
  r(2, 5, 28, 9, '#304c55');
  r(3, 6, 26, 7, '#5b8994');
  r(4, 6, 24, 1, '#76a0a3');
  r(15, 7, 1, 6, '#4d7b86');
  r(24, 1, 4, 4, '#d8bc8e');
  r(25, 2, 2, 1, '#e9cfa4');
}

function sofaFromSide(r) {
  r(2, 28, 13, 3, '#49302255');
  r(2, 27, 2, 3, '#563c34');
  r(12, 27, 2, 3, '#563c34');
  r(0, 1, 6, 27, '#304c55');
  r(1, 2, 4, 25, '#5b8994');
  r(1, 3, 1, 23, '#76a0a3');
  r(5, 3, 9, 24, '#4b7484');
  r(5, 3, 9, 1, '#67949c');
  r(5, 15, 9, 1, '#426775');
  r(5, 4, 1, 22, '#67949c');
  r(4, 1, 11, 4, '#45656d');
  r(4, 1, 11, 1, '#72989a');
  r(4, 24, 11, 4, '#45656d');
  r(4, 24, 11, 1, '#72989a');
  r(4, 27, 11, 1, '#304c55');
  r(8, 19, 4, 4, '#d8bc8e');
  r(8, 19, 3, 1, '#e9cfa4');
}

sprite('sofa90', 128, extrasTop, 16, 32, sofaFromSide);
sprite('sofa270', 144, extrasTop, 16, 32, r => sofaFromSide(mirrored(r, 16)));
sprite('sofa180', 160, extrasTop, 32, 16, sofaFromBehind);

function bookshelfFront(r) {
  const spines = ['#b1574e', '#d9a441', '#5b8994', '#7a9d87', '#9d667e', '#d8bc8e', '#687a9b', '#b88b4f'];
  r(1, 14, 30, 2, '#49302250');
  r(0, 1, 32, 14, '#4a2f20');
  r(1, 2, 30, 2, '#b07a4a');
  r(1, 2, 30, 1, '#c98e58');
  r(1, 4, 30, 10, '#5a3a24');
  r(1, 8, 30, 1, '#8f5e37');
  r(1, 13, 30, 1, '#8f5e37');
  r(15, 4, 2, 10, '#8f5e37');
  for (let i = 0; i < 12; i++) {
    const x = 2 + i * 2 + (i >= 6 ? 2 : 0);
    r(x, 5 + (i % 3 === 1 ? 1 : 0), 2, 3 - (i % 3 === 1 ? 1 : 0), spines[i % spines.length]);
    r(x, 9 + (i % 4 === 2 ? 1 : 0), 2, 4 - (i % 4 === 2 ? 1 : 0), spines[(i + 3) % spines.length]);
  }
}

function bookshelfBack(r) {
  r(1, 14, 30, 2, '#49302250');
  r(0, 1, 32, 14, '#4a2f20');
  r(1, 2, 30, 2, '#b07a4a');
  r(1, 2, 30, 1, '#c98e58');
  r(1, 4, 30, 10, '#8f5e37');
  for (const x of [8, 16, 24]) r(x, 4, 1, 10, '#7d4f31');
  r(1, 8, 30, 1, '#7d4f31');
  r(1, 13, 30, 1, '#6e4529');
}

sprite('bookshelf0', 160, extrasTop + 16, 32, 16, bookshelfFront);
sprite('bookshelf180', 192, extrasTop, 32, 16, bookshelfBack);

sprite('lamp', 192, extrasTop + 16, 16, 16, r => {
  r(4, 13, 8, 2, '#49302250');
  r(5, 12, 6, 2, '#3f3431');
  r(6, 12, 3, 1, '#5a4a3c');
  r(7, 5, 2, 8, '#5a4a3c');
  r(3, 1, 10, 6, '#7b5a2e');
  r(4, 1, 8, 5, '#e8c97e');
  r(4, 1, 8, 1, '#f6e2a4');
  r(4, 5, 8, 1, '#c79f58');
  r(5, 3, 2, 1, '#f6e2a4');
});

const paintTop = extrasTop + 32;
sprite('paint:woodWarm', 0, paintTop, 16, 16, r => wood(r, warmWood));
sprite('paint:woodDark', 16, paintTop, 16, 16, r => wood(r, darkWood));
sprite('paint:tileCream', 32, paintTop, 16, 16, tileFloor);
sprite('paint:carpetGreen', 48, paintTop, 16, 16, carpet);
sprite('paint:wallCream', 64, paintTop, 16, 16, r => wall(r));
sprite('paint:wallBrick', 80, paintTop, 16, 16, brickWall);
sprite('paint:wallSage', 96, paintTop, 16, 16, r => wall(r, sage));

function shade(hex, amount) {
  const rgb = Buffer.from(hex.slice(1), 'hex');
  return `#${rgb.map(channel => Math.max(0, Math.min(255, channel + amount))).toString('hex')}`;
}

function face(r, look, y, back) {
  const hairLight = shade(look.hair, 24);
  r(4, y + 1, 8, 8, '#3e302c');
  r(3, y + 3, 10, 5, '#3e302c');
  r(5, y, 6, 1, look.hair);
  r(4, y + 1, 8, back ? 7 : 4, look.hair);
  r(5, y + 1, 4, 1, hairLight);
  r(5, y + 8, 6, 2, shade(look.skin, -25));
  if (back) {
    r(5, y + 7, 6, 1, look.hair);
    r(3, y + 6, 1, 2, look.skin);
    r(12, y + 6, 1, 2, look.skin);
  } else {
    r(4, y + 4, 8, 3, shade(look.skin, -15));
    r(5, y + 4, 6, 4, look.skin);
    r(5, y + 5, 1, 1, '#52382f');
    r(10, y + 5, 1, 1, '#52382f');
    r(7, y + 7, 2, 1, shade(look.skin, -20));
  }
  if (look.cut === 'wave') r(4, y + 2, 2, 3, look.hair);
  if (look.cut === 'bob') {
    r(3, y + 4, 2, 4, look.hair);
    r(11, y + 4, 2, 4, look.hair);
  }
}

function shadow(r) {
  r(2, 29, 12, 2, '#3f2b2240');
  r(4, 28, 8, 4, '#3f2b2260');
}

function leg(r, x, end) {
  r(x, 22, 3, end - 22, '#554a48');
  r(x, 23, 1, end - 24, '#6f6058');
  r(x - 1, end - 1, 4, 2, '#3f3431');
}

function frontOrBack(r, look, back, step = -1) {
  const walking = step !== -1;
  const raised = step === 1 ? 1 : 0;
  const leftArm = walking && step === 0 ? 18 : 16;
  const rightArm = walking && step === 1 ? 18 : 16;
  shadow(r);
  leg(r, 5, walking && step === 0 ? 27 : 30);
  leg(r, 9, walking && step === 1 ? 27 : 30);
  r(3, leftArm, 3, 5, shade(look.shirt, -30));
  r(10, rightArm, 3, 5, shade(look.shirt, -30));
  r(3, leftArm + 4, 2, 2, look.skin);
  r(11, rightArm + 4, 2, 2, look.skin);
  r(5, 15 - raised, 6, 9, look.shirt);
  r(5, 22, 6, 2, shade(look.shirt, -23));
  r(6, 16 - raised, 4, 1, shade(look.shirt, 27));
  face(r, look, 6 - raised, back);
}

function walkRight(r, look, step) {
  const leadingX = step === 0 ? 10 : 4;
  const trailingX = step === 0 ? 4 : 10;
  const armX = step === 0 ? 4 : 9;
  const y = 6 - step;
  shadow(r);
  r(trailingX, 24, 3, 4, '#463d3e');
  r(trailingX, 27, 4, 2, '#3f3431');
  r(6, 21, 5, 5, '#554a48');
  r(leadingX, 25, 3, 5, '#6f6058');
  r(leadingX, 29, 4, 2, '#3f3431');
  r(5, y + 9, 6, 9, look.shirt);
  r(armX, y + 11, 3, 6, shade(look.shirt, -28));
  r(armX + 1, y + 16, 2, 2, look.skin);
  r(5, y + 1, 7, 8, '#3e302c');
  r(6, y, 5, 2, look.hair);
  r(5, y + 2, 7, 3, look.hair);
  r(6, y + 1, 3, 1, shade(look.hair, 24));
  r(8, y + 4, 4, 4, look.skin);
  r(12, y + 5, 1, 2, look.skin);
  r(11, y + 4, 1, 1, '#52382f');
  r(8, y + 8, 3, 1, shade(look.skin, -15));
  if (look.cut === 'bob') r(5, y + 4, 2, 5, look.hair);
}

function typing(r, look, step) {
  const leftHand = 14 + step * 2;
  const rightHand = 16 - step * 2;
  shadow(r);
  r(4, 23, 8, 5, '#554a48');
  r(4, 27, 3, 2, '#3f3431');
  r(9, 27, 3, 2, '#3f3431');
  r(4, 19, 8, 6, look.shirt);
  r(5, 23, 6, 2, shade(look.shirt, -23));
  r(2, leftHand + 1, 3, 21 - leftHand, shade(look.shirt, -25));
  r(11, rightHand + 1, 3, 21 - rightHand, shade(look.shirt, -25));
  r(2, leftHand, 2, 3, look.skin);
  r(12, rightHand, 2, 3, look.skin);
  face(r, look, 9, true);
}

function seatedFront(r, look, step) {
  shadow(r);
  r(4, 23, 8, 5, '#554a48');
  r(4, 27, 3, 2, '#3f3431');
  r(9, 27, 3, 2, '#3f3431');
  r(4, 19, 8, 6, look.shirt);
  r(5, 23, 6, 2, shade(look.shirt, -23));
  r(2, 19, 3, 5, shade(look.shirt, -25));
  r(11, 19, 3, 5, shade(look.shirt, -25));
  r(4, 23 + step, 3, 2, look.skin);
  r(9, 24 - step, 3, 2, look.skin);
  face(r, look, 9, false);
}

function seatedSide(r, look, step) {
  const y = 9;
  shadow(r);
  r(5, 24, 8, 3, '#554a48');
  r(11, 26, 3, 3, '#554a48');
  r(11, 29, 4, 2, '#3f3431');
  r(5, y + 9, 6, 7, look.shirt);
  r(5, 23, 6, 2, shade(look.shirt, -23));
  r(5, y + 1, 7, 8, '#3e302c');
  r(6, y, 5, 2, look.hair);
  r(5, y + 2, 7, 3, look.hair);
  r(6, y + 1, 3, 1, shade(look.hair, 24));
  r(8, y + 4, 4, 4, look.skin);
  r(12, y + 5, 1, 2, look.skin);
  r(11, y + 4, 1, 1, '#52382f');
  r(8, y + 8, 3, 1, shade(look.skin, -15));
  if (look.cut === 'bob') r(5, y + 4, 2, 5, look.hair);
  r(7, y + 10, 3, 3, shade(look.shirt, -28));
  r(9, y + 12 + step, 5, 2, shade(look.shirt, -28));
  r(13, y + 12 + step, 2, 2, look.skin);
}

const frames = {
  idle: (r, look) => frontOrBack(r, look, false),
  walkDown0: (r, look) => frontOrBack(r, look, false, 0),
  walkDown1: (r, look) => frontOrBack(r, look, false, 1),
  walkUp0: (r, look) => frontOrBack(r, look, true, 0),
  walkUp1: (r, look) => frontOrBack(r, look, true, 1),
  walkSide0: (r, look) => walkRight(r, look, 0),
  walkSide1: (r, look) => walkRight(r, look, 1),
  type0: (r, look) => typing(r, look, 0),
  type1: (r, look) => typing(r, look, 1),
  typeDown0: (r, look) => seatedFront(r, look, 0),
  typeDown1: (r, look) => seatedFront(r, look, 1),
  typeSide0: (r, look) => seatedSide(r, look, 0),
  typeSide1: (r, look) => seatedSide(r, look, 1),
};

for (const [row, [key, look]] of Object.entries(looks).entries()) {
  const y = characterTop + row * 32;
  characters[key] = Object.fromEntries(Object.entries(frames).map(([frame, paint], column) => {
    const rect = { x: column * 16, y, w: 16, h: 32 };
    paint(brush(rect), look);
    return [frame, rect];
  }));
}

const furniture = {
  desk: {
    names: { en: 'Desk', tr: 'Çalışma masası' }, w: 2, h: 2,
    sprites: { 0: 'desk0', 90: 'desk90', 180: 'desk180', 270: 'desk270' },
    solid: [[0, 0], [1, 0]], seat: [0, 1], layer: 'object',
  },
  sofa: {
    names: { en: 'Sofa', tr: 'Kanepe' }, w: 2, h: 1,
    sprites: { 0: 'sofa', 90: 'sofa90', 180: 'sofa180', 270: 'sofa270' }, solid: 'all', layer: 'object',
  },
  table: { names: { en: 'Table', tr: 'Masa' }, w: 1, h: 1, sprites: { 0: 'table' }, solid: 'all', layer: 'object' },
  plant: { names: { en: 'Plant', tr: 'Bitki' }, w: 1, h: 1, sprites: { 0: 'plant' }, solid: 'all', layer: 'object' },
  rug: {
    names: { en: 'Rug', tr: 'Halı' }, w: 5, h: 4, sprites: { 0: 'rug' }, solid: [], area: 'lounge', layer: 'floor',
  },
  window: {
    names: { en: 'Window', tr: 'Pencere' }, w: 1, h: 1, sprites: { 0: 'window' }, solid: [], mount: 'wall', layer: 'object',
  },
  door: {
    names: { en: 'Door', tr: 'Kapı' }, w: 1, h: 1, sprites: { 0: 'door' }, solid: [], mount: 'wall', door: true,
    layer: 'object',
  },
  bookshelf: {
    names: { en: 'Bookshelf', tr: 'Kitaplık' }, w: 2, h: 1, sprites: { 0: 'bookshelf0', 180: 'bookshelf180' },
    solid: 'all', layer: 'object',
  },
  lamp: { names: { en: 'Lamp', tr: 'Lamba' }, w: 1, h: 1, sprites: { 0: 'lamp' }, solid: 'all', layer: 'object' },
};

const paints = {
  woodWarm: { kind: 'floor', sprite: 'paint:woodWarm', names: { en: 'Warm wood', tr: 'Sıcak ahşap' } },
  woodDark: { kind: 'floor', sprite: 'paint:woodDark', names: { en: 'Dark wood', tr: 'Koyu ahşap' } },
  tileCream: { kind: 'floor', sprite: 'paint:tileCream', names: { en: 'Cream tile', tr: 'Krem karo' } },
  carpetGreen: { kind: 'floor', sprite: 'paint:carpetGreen', names: { en: 'Green carpet', tr: 'Yeşil halı' } },
  wallCream: { kind: 'wall', sprite: 'paint:wallCream', names: { en: 'Cream wall', tr: 'Krem duvar' } },
  wallBrick: { kind: 'wall', sprite: 'paint:wallBrick', names: { en: 'Brick wall', tr: 'Tuğla duvar' } },
  wallSage: { kind: 'wall', sprite: 'paint:wallSage', names: { en: 'Sage wall', tr: 'Adaçayı duvar' } },
};

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, chunk.length - 4)), chunk.length - 4);
  return chunk;
}

const header = Buffer.alloc(13);
header.writeUInt32BE(width, 0);
header.writeUInt32BE(height, 4);
header[8] = 8; // bits per channel
header[9] = 6; // RGBA

const stride = width * 4;
const scanlines = Buffer.alloc((stride + 1) * height);
for (let y = 0; y < height; y++) {
  // The zero filter byte at the start of each row leaves RGBA bytes unfiltered.
  pixels.copy(scanlines, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
}

const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  pngChunk('IHDR', header),
  pngChunk('IDAT', deflateSync(scanlines, { level: 9 })),
  pngChunk('IEND', Buffer.alloc(0)),
]);

const output = new URL('../ui/src/office/assets/', import.meta.url);
mkdirSync(output, { recursive: true });
writeFileSync(new URL('atlas.png', output), png);
writeFileSync(new URL('atlas.json', output), `${JSON.stringify({
  version: 2, tile, sprites, furniture, paints, characters,
}, null, 2)}\n`);
