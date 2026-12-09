import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Water } from 'three/addons/objects/Water.js';
import { Sky } from 'three/addons/objects/Sky.js';
import { BirdStrikeEvent } from './BirdStrikeEvent.js';
import { createLiftSystem } from './lift.js';
import { createRecords, formatTime } from './records.js';
import { createTutorial } from './tutorial.js';
import { createPanels } from './ui.js';
import { createReplay } from './replay.js';
import { createRoads, loadRoadsGeoJSON } from './roads.js';
import { createBuildings, loadBuildingsBinary } from './buildings.js';
import { loadTilesInto } from './tiles.js';
import { createAudio } from './audio.js';
import { createTouchControls } from './touch.js';

let birdEvent = null;

function getGroundSceneY(x, z) {
  const g = groundAt(x, z);
  if (Number.isNaN(g)) return sy(LAKE_LEVEL);
  const elev = inLake(x, z) ? Math.max(g, LAKE_LEVEL) : g;
  return sy(elev);
}

function triggerBirdFlock(side = 1) {
  if (birdEvent && !birdEvent.finished) return;
  birdEvent = new BirdStrikeEvent({
    duration: 8,
    count: 20,
    side,
    spread: 16,
    flockScale: 4.5
  });
  birdEvent.start({
    scene,
    gliderState: {
      x: F.x,
      y: sy(F.alt),
      z: F.z,
      bearing: F.bearing
    },
    getGroundSceneY
  });
}

// Optional test trigger on KeyB
addEventListener('keydown', e => {
  if (e.code === 'KeyB' && F.state === 'flying') {
    triggerBirdFlock(Math.random() < 0.5 ? -1 : 1);
  }
});

// (The bird flock is advanced inside animate() below.)

const LAKE_GEOJSON_URL = 'https://mapsmania.github.io/mapchallenge/lac.geojson';

// Roads are decorative: if neither URL loads, the game simply runs without them.
const ROADS_GEOJSON_URLS = [
  'https://mapsmania.github.io/mapchallenge/annecy/annecyroads.geojson',
  'https://raw.githubusercontent.com/mapsmania/mapchallenge/main/annecy/annecyroads.geojson'
];
const roadsPromise = loadRoadsGeoJSON(ROADS_GEOJSON_URLS);   // runs while the lake and tiles load

// Buildings: the compact file written by make_buildings.py (about 0.5 MB, not the 20 MB GeoJSON).
const BUILDINGS_URLS = [
  'https://mapsmania.github.io/mapchallenge/annecy/buildings.bin',
  'https://raw.githubusercontent.com/mapsmania/mapchallenge/main/annecy/buildings.bin'
];
const buildingsPromise = loadBuildingsBinary(BUILDINGS_URLS);
// The lake outline downloads alongside the elevation tiles, roads and buildings; it is awaited
// further down, once the tiles are in.
const lakePromise = (async () => {
  const response = await fetch(LAKE_GEOJSON_URL);
  if (!response.ok) throw new Error(`Could not load lake GeoJSON: HTTP ${response.status}`);
  const geojson = await response.json();
  if (!geojson.features?.length) throw new Error('The lake GeoJSON contains no features.');
  return geojson;
})();
lakePromise.catch(() => {});   // the error is raised where the result is awaited, not as a stray rejection

function extractRings(geojson) {
  const rings = [];
  for (const f of geojson.features || []) {
    const g = f.geometry;
    if (!g) continue;
    if (g.type === 'Polygon' && g.coordinates?.[0]) rings.push(g.coordinates[0]);
    else if (g.type === 'MultiPolygon') {
      for (const poly of g.coordinates || []) if (poly?.[0]) rings.push(poly[0]);
    }
  }
  return rings;
}

const LAUNCH = { name:'Col de la Forclaz', lon:6.2449192, lat:45.8085314, color:0xff9d45 };
const LANDING = { name:'Doussard', lon:6.2230868, lat:45.7817662, color:0x37e3e5 };
const ZOOM = 12;
const TILE_SIZE = 512;
const BASE_ELEVATION = 400;
const LAKE_LEVEL = 447;
const AREA = { minLon:6.09, maxLon:6.29, minLat:45.75, maxLat:45.93 };

/* ───────── FLIGHT TUNING ───────── */
const FLY = {
  startTurnDeg: 30,
  speedMin: 24, speedMax: 38,
  sinkBase: 3.4, sinkFast: 2.4,
  bankMax: 0.6,
  turnRate: 0.55,
  lzRadius: 150,
  launchBoost: 25,
  clearGlide: 6,
  clearMargin: 20
};

/* ───────── LIFT TUNING (thermals + ridge lift) ─────────
   Strengths are scaled to this glider's sink rate (FLY.sinkBase) so that a good thermal
   core really does out-climb the sink, and ridge lift noticeably slows the descent. */
const LIFT = {
  windFromDeg: 250,                                  // wind blows FROM the west-south-west, onto the Forclaz slopes
  windSpeed: 7,                                      // m/s - ridge lift is wind speed x slope
  thermalCount: 9,
  thermalStrength: [FLY.sinkBase * 1.1, FLY.sinkBase * 2.0], // core lift, m/s (weak ones only slow the sink; strong ones climb)
  thermalRadius: [150, 330],                         // metres (the glider's tightest turn is ~75 m)
  cloudBase: 2000,                                   // thermals stop rising here (m a.s.l.)
  ridgeMax: 4,                                       // strongest ridge lift, m/s
  smoothing: 1.5                                     // how quickly the glider responds to changing air (1/s)
};

const container = document.querySelector('#scene');
const loading = document.querySelector('#loading');
const loadtext = document.querySelector('#loadtext');
const status = document.querySelector('#status');

const renderer = new THREE.WebGLRenderer({antialias:true, powerPreference:'high-performance'});
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.7));
renderer.setSize(innerWidth,innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.12;
container.appendChild(renderer.domElement);

const scene = new THREE.Scene();
// (scene.background removed: the Sky dome below replaces it)
scene.fog = new THREE.Fog(0x9bb9c3, 22000, 52000);

const camera = new THREE.PerspectiveCamera(48,innerWidth/innerHeight,1,120000);
scene.add(camera);

const controls = new OrbitControls(camera,renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = .055;
controls.maxPolarAngle = Math.PI*.49;
controls.minDistance = 250;
controls.maxDistance = 45000;

scene.add(new THREE.HemisphereLight(0xd9efff,0x4c5548,2.0));
const sun = new THREE.DirectionalLight(0xffedcf,2.1);
sun.position.set(-8000,14000,6000);
scene.add(sun);

/* ───────── Sky (gives the water something to reflect) ───────── */
const sky = new Sky();
sky.scale.setScalar(100000);
scene.add(sky);
sky.material.uniforms.sunPosition.value.copy(sun.position.clone().normalize());
sky.material.uniforms.turbidity.value = 4;
sky.material.uniforms.rayleigh.value = 1.4;

function tileX(lon,z){return (lon+180)/360*Math.pow(2,z)}
function tileY(lat,z){
  const r=THREE.MathUtils.degToRad(lat);
  return (1-Math.asinh(Math.tan(r))/Math.PI)/2*Math.pow(2,z);
}
function pixelXY(lon,lat,z){
  const n=Math.pow(2,z)*TILE_SIZE;
  const r=THREE.MathUtils.degToRad(lat);
  return {
    x:(lon+180)/360*n,
    y:(1-Math.asinh(Math.tan(r))/Math.PI)/2*n
  };
}

const xMin=Math.floor(tileX(AREA.minLon,ZOOM));
const xMax=Math.floor(tileX(AREA.maxLon,ZOOM));
const yMin=Math.floor(tileY(AREA.maxLat,ZOOM));
const yMax=Math.floor(tileY(AREA.minLat,ZOOM));
const cols=xMax-xMin+1;
const rows=yMax-yMin+1;

const mosaic=document.createElement('canvas');
mosaic.width=cols*TILE_SIZE;
mosaic.height=rows*TILE_SIZE;
const ctx=mosaic.getContext('2d',{willReadFrequently:true});

// All tiles download at once (and are kept in the browser's cache for the next visit).
await loadTilesInto(ctx,{
  zoom:ZOOM,xMin,xMax,yMin,yMax,tileSize:TILE_SIZE,
  onProgress:(done,total)=>{loadtext.textContent=`Loading Mapterhorn elevation tiles… ${done}/${total}`;}
});

// The lake outline has been downloading in the background; it should be here by now.
loadtext.textContent='Loading lake outline…';
const LAKE_GEOJSON = await lakePromise;
const lakeRings = extractRings(LAKE_GEOJSON);
if (!lakeRings.length) throw new Error('No polygon ring found in lake GeoJSON.');

const imageData=ctx.getImageData(0,0,mosaic.width,mosaic.height);
const pixels=imageData.data;
const centerLon=(AREA.minLon+AREA.maxLon)/2;
const centerLat=(AREA.minLat+AREA.maxLat)/2;
const centerPx=pixelXY(centerLon,centerLat,ZOOM);
const worldMeters=2*Math.PI*6378137*Math.cos(THREE.MathUtils.degToRad(centerLat));
const metersPerPixel=worldMeters/(Math.pow(2,ZOOM)*TILE_SIZE);

function localXY(lon,lat){
  const p=pixelXY(lon,lat,ZOOM);
  return {x:(p.x-centerPx.x)*metersPerPixel,z:(p.y-centerPx.y)*metersPerPixel};
}
function pixelAt(lon,lat){
  const p=pixelXY(lon,lat,ZOOM);
  return {x:p.x-xMin*TILE_SIZE,y:p.y-yMin*TILE_SIZE};
}
function elevationAtPixel(px,py){
  const x=THREE.MathUtils.clamp(Math.round(px),0,mosaic.width-1);
  const y=THREE.MathUtils.clamp(Math.round(py),0,mosaic.height-1);
  const i=(y*mosaic.width+x)*4;
  return pixels[i]*256+pixels[i+1]+pixels[i+2]/256-32768;
}
function elevationAt(lon,lat){
  const p=pixelAt(lon,lat);
  return elevationAtPixel(p.x,p.y);
}

function groundAt(x,z){
  const px=x/metersPerPixel+centerPx.x-xMin*TILE_SIZE;
  const py=z/metersPerPixel+centerPx.y-yMin*TILE_SIZE;
  if(px<1||py<1||px>mosaic.width-2||py>mosaic.height-2) return NaN;
  const x0=Math.floor(px),y0=Math.floor(py),fx=px-x0,fy=py-y0,e=elevationAtPixel;
  return e(x0,y0)*(1-fx)*(1-fy)+e(x0+1,y0)*fx*(1-fy)+e(x0,y0+1)*(1-fx)*fy+e(x0+1,y0+1)*fx*fy;
}

const lakeLocalRings=lakeRings.map(ring=>{
  const pts=ring.map(([lon,lat])=>localXY(lon,lat));
  let minX=Infinity,maxX=-Infinity,minZ=Infinity,maxZ=-Infinity;
  for(const p of pts){
    if(p.x<minX)minX=p.x;
    if(p.x>maxX)maxX=p.x;
    if(p.z<minZ)minZ=p.z;
    if(p.z>maxZ)maxZ=p.z;
  }
  return {pts,minX,maxX,minZ,maxZ};
});

function inLake(x,z){
  for(const r of lakeLocalRings){
    if(x<r.minX||x>r.maxX||z<r.minZ||z>r.maxZ)continue;
    const pts=r.pts;
    let inside=false;
    for(let i=0,j=pts.length-1;i<pts.length;j=i++){
      const xi=pts[i].x,zi=pts[i].z;
      const xj=pts[j].x,zj=pts[j].z;
      if((zi>z)!==(zj>z)&&x<(xj-xi)*(z-zi)/((zj-zi)||1e-9)+xi){
        inside=!inside;
      }
    }
    if(inside)return true;
  }
  return false;
}

let exaggeration=1.6;
const step=2;
const segX=Math.floor((mosaic.width-1)/step);
const segY=Math.floor((mosaic.height-1)/step);
const positions=new Float32Array((segX+1)*(segY+1)*3);
const colors=new Float32Array(positions.length);
const heights=new Float32Array((segX+1)*(segY+1));
const wet=new Uint8Array((segX+1)*(segY+1));   // 1 = vertex lies inside the lake polygon
const indices=[];

const cLow   = new THREE.Color('#4b6f52'); // valley / lower forest
const cMid   = new THREE.Color('#7f925f'); // mid-slope / alpine meadow
const cRock  = new THREE.Color('#6f7378'); // exposed limestone / scree
const cHigh  = new THREE.Color('#9ea4ab'); // high alpine rock
const cSnow  = new THREE.Color('#f2f6fa'); // summit snow
const cBed   = new THREE.Color('#1d4a55');
const tmpCol = new THREE.Color();

function writeTerrainColor(h, slopeUp, wx, wz, out) {
  const wave = Math.sin(wx * 0.0035) * Math.cos(wz * 0.0035) * 65;
  const effH = h + wave;

  if (effH < 680) {
    out.copy(cLow);
  } else if (effH < 1150) {
    out.lerpColors(cLow, cMid, (effH - 680) / 470);
  } else if (effH < 1550) {
    out.lerpColors(cMid, cRock, (effH - 1150) / 400);
  } else if (effH < 1850) {
    out.lerpColors(cRock, cHigh, (effH - 1550) / 300);
  } else {
    out.copy(cHigh);
  }

  const elevSnow = THREE.MathUtils.smoothstep(effH, 1520, 1950);
  const flatFactor = THREE.MathUtils.smoothstep(slopeUp, 0.58, 0.88);
  const snowAmount = elevSnow * (0.25 + 0.75 * flatFactor);

  if (snowAmount > 0.001) {
    out.lerp(cSnow, snowAmount);
  }
}

let k = 0;
for (let gy = 0; gy <= segY; gy++) {
  const py = Math.min(gy * step, mosaic.height - 1);
  for (let gx = 0; gx <= segX; gx++) {
    const px = Math.min(gx * step, mosaic.width - 1);
    const wx = (xMin * TILE_SIZE + px - centerPx.x) * metersPerPixel;
    const wz = (yMin * TILE_SIZE + py - centerPx.y) * metersPerPixel;
    let h = elevationAtPixel(px, py);
    const isWet = inLake(wx, wz);
    wet[k] = isWet ? 1 : 0;
    if (isWet) {
      h = Math.min(h, LAKE_LEVEL - 3);
    }
    positions[k * 3] = wx;
    positions[k * 3 + 1] = (h - BASE_ELEVATION) * exaggeration;
    positions[k * 3 + 2] = wz;
    heights[k] = h;
    k++;
  }
}

// Only drop a triangle when ALL its corners are in the lake. Shore triangles stay, so no gap
// (and no sky showing through) can open up between the water polygon and the terrain.
function triangleInLake(a, b, c) {
  return wet[a] && wet[b] && wet[c];
}

for (let y = 0; y < segY; y++) {
  for (let x = 0; x < segX; x++) {
    const a = y * (segX + 1) + x;
    const b = a + 1;
    const c = a + segX + 1;
    const d = c + 1;

    if (!triangleInLake(a, c, b)) indices.push(a, c, b);
    if (!triangleInLake(b, c, d)) indices.push(b, c, d);
  }
}

const terrainGeometry = new THREE.BufferGeometry();
terrainGeometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
terrainGeometry.setIndex(indices);
terrainGeometry.computeVertexNormals();

const normAttr = terrainGeometry.attributes.normal;
for (let i = 0; i < heights.length; i++) {
  if (wet[i]) {
    tmpCol.copy(cBed);
  } else {
    const wx = positions[i * 3];
    const wz = positions[i * 3 + 2];
    const slopeUp = normAttr.getY(i);
    writeTerrainColor(heights[i], slopeUp, wx, wz, tmpCol);
  }
  colors[i * 3] = tmpCol.r;
  colors[i * 3 + 1] = tmpCol.g;
  colors[i * 3 + 2] = tmpCol.b;
}
terrainGeometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));

const terrain = new THREE.Mesh(
  terrainGeometry,
  new THREE.MeshStandardMaterial({vertexColors:true,roughness:1,metalness:0,side:THREE.DoubleSide})
);
terrain.frustumCulled=false;
scene.add(terrain);

// Height of the terrain *mesh* (not the raw DEM) at a point, for anything that must sit on it.
// The grid cell is split along the b-c diagonal, matching the triangles built above.
function terrainMeshHeightAt(x,z){
  const gx=(x/metersPerPixel+centerPx.x-xMin*TILE_SIZE)/step;
  const gy=(z/metersPerPixel+centerPx.y-yMin*TILE_SIZE)/step;
  if(!(gx>=0&&gy>=0&&gx<segX&&gy<segY))return NaN;
  const ix=Math.floor(gx),iy=Math.floor(gy),fx=gx-ix,fy=gy-iy;
  const a=iy*(segX+1)+ix,b=a+1,c=a+segX+1,d=c+1;
  const ha=heights[a],hb=heights[b],hc=heights[c],hd=heights[d];
  return fx+fy<=1
    ?ha+fx*(hb-ha)+fy*(hc-ha)
    :hd+(1-fx)*(hc-hd)+(1-fy)*(hb-hd);
}

/* ───────── Lake Water Mesh from GeoJSON Rings ───────── */
const lakeGroup=new THREE.Group();
lakeGroup.position.y=(LAKE_LEVEL-BASE_ELEVATION)*exaggeration;
scene.add(lakeGroup);

const waterMeshes=[];

function makeWaterNormals(size=256){
  const canvas=document.createElement('canvas');
  canvas.width=size;
  canvas.height=size;
  const g=canvas.getContext('2d');
  const img=g.createImageData(size,size);
  const d=img.data;

  for(let y=0;y<size;y++){
    const ny=(y/size)*Math.PI*2;
    for(let x=0;x<size;x++){
      const nx=(x/size)*Math.PI*2;
      const dx=Math.cos(nx*3+Math.sin(ny*2))*0.4+Math.cos(nx*7-ny*5)*0.25;
      const dy=Math.sin(ny*3+Math.cos(nx*2))*0.4+Math.sin(ny*7+nx*5)*0.25;
      const idx=(y*size+x)*4;
      d[idx]=Math.round((dx*0.5+0.5)*255);
      d[idx+1]=Math.round((dy*0.5+0.5)*255);
      d[idx+2]=220;
      d[idx+3]=255;
    }
  }
  g.putImageData(img,0,0);

  const tex=new THREE.CanvasTexture(canvas);
  tex.wrapS=THREE.RepeatWrapping;
  tex.wrapT=THREE.RepeatWrapping;
  return tex;
}

const waterNormals=makeWaterNormals();

for(const ring of lakeRings){
  if(ring.length<3)continue;

  const shape=new THREE.Shape();
  ring.forEach(([lon,lat],idx)=>{
    const p=localXY(lon,lat);
    if(idx===0)shape.moveTo(p.x,-p.z);
    else shape.lineTo(p.x,-p.z);
  });
  shape.closePath();

  const geo=new THREE.ShapeGeometry(shape,12);

  const uv=geo.attributes.uv;
  const pos=geo.attributes.position;
  for(let i=0;i<uv.count;i++){
    uv.setXY(i,pos.getX(i)*0.02,pos.getY(i)*0.02);
  }
  uv.needsUpdate=true;

  const water=new Water(geo,{
    textureWidth:512,
    textureHeight:512,
    waterNormals,
    sunDirection:sun.position.clone().normalize(),
    sunColor:0xffedcf,
    waterColor:0x155e75,
    distortionScale:1.8,
    fog:scene.fog!==undefined
  });

  water.rotation.x=-Math.PI/2;
  water.material.uniforms.size.value=4.0;
  lakeGroup.add(water);
  waterMeshes.push(water);
}

function makeLabel(text,color){
  const c=document.createElement('canvas');
  c.width=512;c.height=128;
  const g=c.getContext('2d');
  g.fillStyle='rgba(5,17,23,.82)';
  g.strokeStyle=color;
  g.lineWidth=5;
  g.beginPath();
  g.roundRect(8,8,496,112,22);
  g.fill();g.stroke();
  g.font='bold 34px system-ui';
  g.fillStyle='#f2fbfc';
  g.textAlign='center';
  g.textBaseline='middle';
  g.fillText(text,256,65);
  const tex=new THREE.CanvasTexture(c);
  tex.colorSpace=THREE.SRGBColorSpace;
  const sprite=new THREE.Sprite(new THREE.SpriteMaterial({map:tex,transparent:true,depthTest:false}));
  sprite.scale.set(450,112,1);
  sprite.renderOrder=10;
  return sprite;
}

function addMarker(point){
  const p=localXY(point.lon,point.lat);
  const h=elevationAt(point.lon,point.lat);
  const group=new THREE.Group();
  group.position.set(p.x,(h-BASE_ELEVATION)*exaggeration,p.z);
  scene.add(group);
  const mat=new THREE.MeshStandardMaterial({
    color:point.color,
    emissive:point.color,
    emissiveIntensity:.55
  });
  const pin=new THREE.Mesh(new THREE.CylinderGeometry(6,10,95,10),mat);
  pin.position.y=48;
  group.add(pin);
  const orb=new THREE.Mesh(new THREE.SphereGeometry(20,16,12),mat);
  orb.position.y=102;
  group.add(orb);
  const label=makeLabel(point.name,point.name.includes('Forclaz')?'#ff9d45':'#37e3e5');
  label.position.set(0,220,0);
  group.add(label);
  return {group,point};
}

const launchMarker=addMarker(LAUNCH);
const landingMarker=addMarker(LANDING);

const lz=localXY(LANDING.lon,LANDING.lat);
const lzY=(landingMarker.group.position.y);
const ring=new THREE.Mesh(
  new THREE.RingGeometry(90,105,64),
  new THREE.MeshBasicMaterial({color:0x37e3e5,side:THREE.DoubleSide})
);
ring.rotation.x=-Math.PI/2;
ring.position.set(lz.x,lzY+2,lz.z);
scene.add(ring);

const beam=new THREE.Mesh(
  new THREE.CylinderGeometry(2,2,220,8,1,true),
  new THREE.MeshBasicMaterial({color:0x37e3e5,transparent:true,opacity:.35})
);
beam.position.set(lz.x,lzY+110,lz.z);
scene.add(beam);

/* ───────── Glider (external view, nose = +z) ───────── */
const glider=new THREE.Group();
const wingGeo=new THREE.BufferGeometry();
wingGeo.setAttribute('position',new THREE.Float32BufferAttribute([-95,0,-20,95,0,-20,0,8,34],3));
wingGeo.setIndex([0,2,1]);
wingGeo.computeVertexNormals();
glider.add(new THREE.Mesh(
  wingGeo,
  new THREE.MeshStandardMaterial({
    color:0x26333b,
    side:THREE.DoubleSide,
    roughness:.7
  })
));
const keel=new THREE.Mesh(
  new THREE.CylinderGeometry(2,2,58,6),
  new THREE.MeshStandardMaterial({color:0xffa14a})
);
keel.rotation.x=Math.PI/2;
keel.position.set(0,-8,5);
glider.add(keel);
glider.rotation.order='YXZ';
scene.add(glider);

/* ───────── Cockpit (child of camera): wing overhead + control bar ───────── */
const cockpit=new THREE.Group();
{
  const wg=new THREE.BufferGeometry();
  wg.setAttribute('position',new THREE.Float32BufferAttribute([
    0,2.3,-6.5,
    -4.6,1.9,-0.6,
    4.6,1.9,-0.6
  ],3));
  wg.setIndex([0,1,2]);
  cockpit.add(new THREE.Mesh(
    wg,
    new THREE.MeshBasicMaterial({color:0xff9d45,side:THREE.DoubleSide})
  ));
  const dark=new THREE.MeshBasicMaterial({color:0x1b2328});
  const bar=new THREE.Mesh(
    new THREE.CylinderGeometry(.035,.035,1.7,8).rotateZ(Math.PI/2),
    dark
  );
  bar.position.set(0,-.62,-1.3);
  cockpit.add(bar);
  for(const s of [-1,1]){
    const up=new THREE.Mesh(
      new THREE.CylinderGeometry(.03,.03,2.7,6),
      dark
    );
    up.position.set(s*.85,.72,-1.1);
    up.rotation.z=-s*.1;
    cockpit.add(up);
  }
}
camera.add(cockpit);

/* ───────── Flight state ───────── */
const launchLocal=localXY(LAUNCH.lon,LAUNCH.lat);
const landingLocal=localXY(LANDING.lon,LANDING.lat);
const launchGround=elevationAt(LAUNCH.lon,LAUNCH.lat);
const landingGround=elevationAt(LANDING.lon,LANDING.lat);

const bearingTo=(ax,az,bx,bz)=>Math.atan2(bx-ax,-(bz-az));
const startBearing=bearingTo(
  launchLocal.x,launchLocal.z,
  landingLocal.x,landingLocal.z
)+THREE.MathUtils.degToRad(FLY.startTurnDeg);

const sy=alt=>(alt-BASE_ELEVATION)*exaggeration;

const F={
  state:'ready',
  x:0,z:0,alt:0,bearing:0,bank:0,trim:.5,
  t:0,speed:0,sink:0,agl:0,trailT:0,
  lift:0,        // smoothed vertical air speed under the glider (+ up), m/s
  sinkNet:0,     // sink minus lift: the glider's actual descent rate (negative = climbing)
  air:null       // latest { w, thermal, ridge } sample
};
const keys={};

/* ───────── Lift: thermals + ridge lift ───────── */
// Ground height for the lift maths: the lake surface is the floor over water.
const liftTerrain=(x,z)=>{
  const g=groundAt(x,z);
  return Number.isNaN(g)?NaN:Math.max(g,LAKE_LEVEL);
};
const liftBounds=(()=>{
  const a=localXY(AREA.minLon,AREA.minLat);
  const b=localXY(AREA.maxLon,AREA.maxLat);
  return {
    minX:Math.min(a.x,b.x),maxX:Math.max(a.x,b.x),
    minZ:Math.min(a.z,b.z),maxZ:Math.max(a.z,b.z)
  };
})();
const sunHoriz=Math.hypot(sun.position.x,sun.position.z);
const lift=createLiftSystem({
  THREE,scene,renderer,
  terrain:liftTerrain,
  sy,
  getExaggeration:()=>exaggeration,
  baseElevation:BASE_ELEVATION,
  lakeLevel:LAKE_LEVEL,
  bounds:liftBounds,
  route:{from:launchLocal,to:landingLocal},   // keeps a couple of thermals near the flight line
  sunDir:{x:sun.position.x/sunHoriz,z:sun.position.z/sunHoriz},
  wind:{fromDeg:LIFT.windFromDeg,speed:LIFT.windSpeed},
  options:{
    thermalCount:LIFT.thermalCount,
    strengthRange:LIFT.thermalStrength,
    radiusRange:LIFT.thermalRadius,
    cloudBase:LIFT.cloudBase,
    ridge:{maxUp:LIFT.ridgeMax}
  }
});

const trailMax=4000;
const trailPos=new Float32Array(trailMax*3);
const trailGeo=new THREE.BufferGeometry();
trailGeo.setAttribute('position',new THREE.BufferAttribute(trailPos,3));
trailGeo.setDrawRange(0,0);

const trail=new THREE.Line(
  trailGeo,
  new THREE.LineBasicMaterial({color:0xffd08a})
);
trail.frustumCulled=false;
scene.add(trail);
let trailN=0;

const $=id=>document.getElementById(id);
let mode='fpv';

/* ───────── Game modes, records, tutorial ───────── */
// 'landing'   : land as close to the Doussard target as possible
// 'endurance' : stay in the air as long as possible (unlocked after the first flight)
const records=createRecords();
let gameMode=records.getGameMode();

/* ───────── Sound: vario beeps, wind, landing ───────── */
const audio=createAudio({enabled:records.isSoundOn()});
// Browsers only allow audio after a click or key press; any of them will do.
for(const ev of ['pointerdown','keydown'])addEventListener(ev,()=>audio.unlock(),{capture:true,passive:true});

/* ───────── Touch controls (phones and tablets) ─────────
   Left / right pads, a LAUNCH button and a ☰ menu. They set the same key flags as the keyboard. */
const touch=createTouchControls({keys,onLaunch:launch});

const panels=createPanels({
  records,
  onModeChange:m=>{if(F.state!=='flying')setGameMode(m);},
  onReplayTutorial:()=>{
    if(F.state==='ended')flyAgain();
    tutorial.start();
  }
});

const tutorial=createTutorial({
  flight:F,
  keys,
  getGameMode:()=>gameMode,
  getInput:()=>touch.isTouch()?'touch':'keys',
  info:{
    descent:Math.round((launchGround-landingGround)/10)*10,
    lzRadius:FLY.lzRadius,
    cloudBase:LIFT.cloudBase
  },
  onClose:()=>records.markTutorialDone()
});

const readyHtml=m=>
  'READY ON THE RAMP<br><small style="font-size:11px;letter-spacing:.05em">'+(touch.isTouch()?'Tap LAUNCH':'Press LAUNCH or Space')+'</small>'+
  (m==='endurance'
    ?'<br><small style="font-size:11px;letter-spacing:.05em">Endurance: stay airborne as long as you can</small>'
    :'');

touch.onChange(()=>{$('ready').innerHTML=readyHtml(gameMode);});   // wording follows the input in use

function applyGameModeUI(){
  const landing=gameMode==='landing';
  panels.setMode(gameMode);
  // Landing-zone visuals only make sense when the landing is the objective.
  landingMarker.group.visible=landing;
  ring.visible=landing;
  beam.visible=landing;
  $('nav').style.display=landing?'':'none';
  $('fDist').parentElement.querySelector('small').textContent=landing?'TO LZ':'TIME';
  $('ready').innerHTML=readyHtml(gameMode);
}

function setGameMode(m){
  if(m==='endurance'&&!records.isEnduranceUnlocked())return;
  if(m===gameMode)return;
  const wasEnded=F.state==='ended';
  gameMode=m;
  records.setGameMode(m);
  if(wasEnded)flyAgain();else resetFlight();
  applyGameModeUI();
  if(tutorial.isActive())tutorial.start();   // re-word the open tutorial card for the new mode
}

function setMode(m){
  mode=m;
  controls.enabled=m==='map';
  cockpit.visible=m==='fpv';
  glider.visible=m==='map';
  camera.fov=m==='fpv'?70:48;
  camera.updateProjectionMatrix();
  if(m==='map'){
    camera.position.copy(initialCam);
    controls.target.copy(initialTarget);
    controls.update();
  }
}

function pickBearing(){
  const a0=launchGround+2+FLY.launchBoost;
  const clear=b=>{
    for(let d=60;d<=2500;d+=60){
      const g=groundAt(
        launchLocal.x+Math.sin(b)*d,
        launchLocal.z-Math.cos(b)*d
      );
      if(!Number.isNaN(g)&&a0-d/FLY.clearGlide-g<FLY.clearMargin)return false;
    }
    return true;
  };
  let best=null;
  for(let deg=0;deg<=180;deg+=5){
    for(const sgn of [1,-1]){
      const b=startBearing+THREE.MathUtils.degToRad(deg*sgn);
      if(clear(b)){best=b;break;}
    }
    if(best!==null)break;
  }
  return best??startBearing;
}

// Start over after a finished flight. finish() leaves the game in map view, so go back to the cockpit.
function flyAgain(){
  resetFlight();
  setMode('fpv');
}

function resetFlight(){
  replay.reset();
  audio.silence();
  F.state='ready';
  F.x=launchLocal.x;
  F.z=launchLocal.z;
  F.alt=launchGround+2;
  F.bearing=pickBearing();
  F.bank=0;
  F.trim=.5;
  F.t=0;
  F.speed=0;
  F.sink=0;
  F.lift=0;
  F.sinkNet=0;
  F.air=null;
  lift.reseed();               // a fresh set of thermals for every flight
  trailN=0;
  trailGeo.setDrawRange(0,0);
  $('result').style.display='none';
  $('ready').style.display='block';
  $('launch').disabled=false;
  panels.clearResult();
  panels.setBusy(false);
}

function launch(){
  if(F.state!=='ready')return;
  F.state='flying';
  $('ready').style.display='none';
  $('launch').disabled=true;
  panels.setBusy(true);   // the mode can't change mid-flight
  replay.record(F,true);
  audio.unlock();
}

// outcome: 'perfect' | 'good' | 'off-field' | 'landed' | 'splash' | 'crash' | 'oob'
function finish(title,text,outcome='other',dist=null){
  F.state='ended';
  replay.record(F,true);   // final sample so the replay ends exactly where you did
  audio.landing(outcome);  // thud, splash or crash (and the wind dies away)

  // Switch to the map view to show the completed flight
  setMode('map');

  // Log the flight. The first finished flight also unlocks Endurance and ends the tutorial.
  tutorial.stop();
  const logged=records.logFlight(gameMode,{outcome,dist,t:F.t});
  const unlocked=records.markFirstFlightDone();
  if(unlocked)records.markTutorialDone();

  $('rTitle').textContent=title;
  $('rText').textContent=text;
  panels.showResult({mode:gameMode,logged,dist,t:F.t,unlocked});
  panels.refresh();
  panels.setBusy(false);
  $('result').style.display='grid';
}

function land(){
  const d=Math.round(Math.hypot(
    F.x-landingLocal.x,
    F.z-landingLocal.z
  ));
  const g=a=>groundAt(F.x+a[0],F.z+a[1]);
  const slope=Math.hypot(
    g([30,0])-g([-30,0]),
    g([0,30])-g([0,-30])
  )/60;
  if(gameMode==='endurance'){
    const air=formatTime(F.t,true);
    if(inLake(F.x,F.z))
      finish('Splashdown!',`You ditched in the lake after ${air} in the air.`,'splash',d);
    else if(slope>0.45)
      finish('Crash landing',`You hit a steep hillside after ${air} in the air.`,'crash',d);
    else
      finish('Back on the ground',`You touched down safely after ${air} in the air.`,'landed',d);
    return;
  }

  const time=`Flight time ${Math.round(F.t)} s.`;

  if(inLake(F.x,F.z))
    finish('Splashdown!',`You ditched in the lake, ${d} m from the landing zone. ${time}`,'splash',d);
  else if(slope>0.45)
    finish('Crash landing',`You hit a steep hillside, ${d} m from the landing zone. ${time}`,'crash',d);
  else if(d<FLY.lzRadius)
    finish('Perfect landing',`Touched down ${d} m from the Doussard target. ${time}`,'perfect',d);
  else if(d<400)
    finish('Good landing',`Safe on the ground ${d} m from the landing zone. ${time}`,'good',d);
  else
    finish('Landed off-field',`Safe, but ${d} m from the Doussard landing zone. ${time}`,'off-field',d);
}

function stepFlight(dt){
  if(F.state!=='flying')return;

  F.t+=dt;
  const ramp=Math.min(1,F.t/2.5);
  const ease=ramp*ramp*(3-2*ramp);

  const steer=(keys.ArrowRight?1:0)-(keys.ArrowLeft?1:0);
  F.bank+=(steer*FLY.bankMax-F.bank)*Math.min(1,dt*2.5);

  F.trim=THREE.MathUtils.clamp(
    F.trim+((keys.ArrowDown?1:0)-(keys.ArrowUp?1:0))*.6*dt,
    0,1
  );

  const vTarget=FLY.speedMin+(FLY.speedMax-FLY.speedMin)*F.trim;
  F.speed=8+(vTarget-8)*ease;
  F.sink=(
    FLY.sinkBase+
    FLY.sinkFast*F.trim*F.trim+
    .9*Math.pow(F.bank/FLY.bankMax,2)
  )*ease;

  // The air itself: thermals and ridge lift move the whole air mass up or down.
  // The glider responds smoothly so crossing the edge of a thermal is a surge, not a jolt.
  const air=lift.sample(F.x,F.z,F.alt);
  F.air=air;
  F.lift+=(air.w*ease-F.lift)*Math.min(1,dt*LIFT.smoothing);
  F.sinkNet=F.sink-F.lift;

  F.bearing+=F.bank*FLY.turnRate*dt;
  F.x+=Math.sin(F.bearing)*F.speed*dt;
  F.z-=Math.cos(F.bearing)*F.speed*dt;
  F.alt-=F.sinkNet*dt;

  if(F.t<3)F.alt+=FLY.launchBoost/3*dt;

  let ground=groundAt(F.x,F.z);
  if(Number.isNaN(ground)){
    finish(
      'Out of bounds',
      gameMode==='endurance'
        ?`You left the flight zone after ${formatTime(F.t,true)} in the air.`
        :'You left the flight zone.',
      'oob'
    );
    return;
  }

  if(F.alt-ground<60&&inLake(F.x,F.z))ground=LAKE_LEVEL;
  F.agl=F.alt-ground;

  if(F.t<3.5&&F.agl<2){
    F.alt=ground+2;
    F.agl=2;
  }else if(F.agl<1.5){
    F.alt=ground+1.5;
    land();
  }

  replay.record(F);

  F.trailT+=dt;
  if(F.trailT>.25&&trailN<trailMax){
    F.trailT=0;
    trailPos.set([F.x,sy(F.alt),F.z],trailN*3);
    trailN++;
    trailGeo.setDrawRange(0,trailN);
    trailGeo.attributes.position.needsUpdate=true;
  }
}

function updateCamera(){
  const y=sy(F.alt);
  glider.position.set(F.x,y+4,F.z);
  glider.rotation.set(0,Math.PI-F.bearing,F.bank);

  if(mode==='fpv'){
    const pitch=F.state==='flying'
      ?-Math.atan2(F.sink*exaggeration,Math.max(F.speed,1))-.04
      :-.04;
    camera.position.set(F.x,y,F.z);
    camera.rotation.set(pitch,-F.bearing,-F.bank,'YXZ');
  }else{
    controls.update();
  }
}

function updateHud(){
  const dist=Math.hypot(
    F.x-landingLocal.x,
    F.z-landingLocal.z
  );
  const hAbove=F.alt-landingGround;

  $('fAlt').textContent=Math.round(F.alt)+' m';
  $('fAgl').textContent=Math.round(F.agl||F.alt-launchGround)+' m';
  $('fSpd').textContent=Math.round(F.speed*3.6)+' km/h';
  // Net descent rate: sink minus lift. Negative means you are climbing.
  $('fSink').textContent=F.sinkNet.toFixed(1)+' m/s';
  const r=$('reach');

  if(gameMode==='endurance'){
    // The flight clock replaces the distance-to-landing-zone readout.
    $('fDist').textContent=formatTime(F.t);
    r.textContent='';
  }else{
    $('fDist').textContent=(dist/1000).toFixed(2)+' km';

    const need=dist/Math.max(hAbove,1);
    const have=F.state==='flying'?F.speed/Math.max(F.sinkNet,.1):0;

    if(F.state==='flying'){
      r.textContent=have>need*1.05?'✓ in range':'✗ too far';
      r.style.color=have>need*1.05?'#6ee7a0':'#ff8a7a';
    }else{
      r.textContent='';
    }
  }

  // Thermal centering indicator
  const thermal=$('thermal');
  const quality=F.air?.thermalQuality ?? 0;

  if(F.state==='flying' && F.air?.thermalId){
    if(quality>.75){
      thermal.textContent='◎ THERMAL CENTRED';
      thermal.style.color='#6ee7a0';
    }else if(quality>.4){
      thermal.textContent='◉ GOOD LIFT — KEEP CIRCLING';
      thermal.style.color='#ffd166';
    }else if(quality>0){
      thermal.textContent='○ THERMAL NEARBY — TURN IN';
      thermal.style.color='#ffb07c';
    }else{
      thermal.textContent='NO THERMAL';
      thermal.style.color='#ff8a7a';
    }
  }else{
    thermal.textContent='';
  }

  const rel=bearingTo(F.x,F.z,landingLocal.x,landingLocal.z)-F.bearing;
  $('navArrow').style.transform=`rotate(${rel}rad)`;
}

/* ───────── Initial map-view camera + UI ───────── */
const initialTarget=new THREE.Vector3(
  (launchLocal.x+landingLocal.x)*0.5,
  sy(LAKE_LEVEL)+200,
  (launchLocal.z+landingLocal.z)*0.5
);
const initialCam=new THREE.Vector3(
  initialTarget.x-3500,
  initialTarget.y+6500,
  initialTarget.z+9500
);

/* ───────── Flight replay ───────── */
const replay=createReplay({
  THREE,camera,controls,glider,cockpit,trailGeo,
  getTrailCount:()=>trailN,
  sy,
  getExaggeration:()=>exaggeration,
  groundY:getGroundSceneY,
  overview:{pos:initialCam,target:initialTarget},
  hudIds:['flight','hint'],            // flight instruments aren't meaningful during a replay
  onDeactivate:()=>setMode(mode),      // puts the normal map view back
  onResults:()=>{$('result').style.display='grid';},
  onAgain:flyAgain
});

/* ───────── Roads ───────── */
const roads=createRoads({
  THREE,scene,
  localXY,
  heightAt:terrainMeshHeightAt,
  baseElevation:BASE_ELEVATION,
  getExaggeration:()=>exaggeration,
  minElevation:LAKE_LEVEL+1          // never let a shoreline road dip under the water
});
loadtext.textContent='Draping roads over the terrain…';
const roadsData=await roadsPromise;
if(roadsData)roads.build(roadsData);

const roadsRow=document.createElement('label');
roadsRow.className='hg-check';
roadsRow.innerHTML='<input type="checkbox" id="roadsToggle" checked> Show roads <kbd>L</kbd>';
roadsRow.hidden=!roads.hasRoads();
$('exaggeration').closest('.control').after(roadsRow);
$('roadsToggle').addEventListener('change',e=>{
  roads.setVisible(e.target.checked);
  e.target.blur();   // keep Space for launching
});

/* ───────── Buildings ───────── */
const buildings=createBuildings({
  THREE,scene,
  localXY,
  heightAt:terrainMeshHeightAt,
  baseElevation:BASE_ELEVATION,
  getExaggeration:()=>exaggeration,
  minElevation:LAKE_LEVEL+1
});
loadtext.textContent='Raising buildings…';
const buildingsData=await buildingsPromise;
if(buildingsData){
  await new Promise(r=>setTimeout(r,0));   // let the loading message paint before the heavy build
  buildings.build(buildingsData);
}

const buildingsRow=document.createElement('label');
buildingsRow.className='hg-check';
buildingsRow.innerHTML='<input type="checkbox" id="buildingsToggle" checked> Show buildings <kbd>H</kbd>';
buildingsRow.hidden=!buildings.hasBuildings();
roadsRow.after(buildingsRow);
$('buildingsToggle').addEventListener('change',e=>{
  buildings.setVisible(e.target.checked);
  e.target.blur();
});

/* ───────── Sound toggle ───────── */
const soundRow=document.createElement('label');
soundRow.className='hg-check';
soundRow.innerHTML='<input type="checkbox" id="soundToggle"> Sound <kbd>V</kbd>';
soundRow.hidden=!(window.AudioContext||window.webkitAudioContext);   // browsers without Web Audio
buildingsRow.after(soundRow);
$('soundToggle').checked=records.isSoundOn();
function setSound(on){
  audio.setEnabled(on);
  records.setSoundOn(on);
  $('soundToggle').checked=on;
}
$('soundToggle').addEventListener('change',e=>{
  setSound(e.target.checked);
  e.target.blur();   // keep Space for launching
});

function updateExaggeration(value){
  exaggeration=value;
  const arr=terrainGeometry.attributes.position.array;

  for(let i=0;i<heights.length;i++){
    arr[i*3+1]=(heights[i]-BASE_ELEVATION)*exaggeration;
  }

  terrainGeometry.attributes.position.needsUpdate=true;
  terrainGeometry.computeVertexNormals();

  lakeGroup.position.y=(LAKE_LEVEL-BASE_ELEVATION)*exaggeration;
  roads.updateHeights();
  buildings.updateHeights();

  for(const m of [launchMarker,landingMarker]){
    m.group.position.y=(elevationAt(m.point.lon,m.point.lat)-BASE_ELEVATION)*exaggeration;
  }
}

$('exaggeration').addEventListener('input',e=>{
  const v=Number(e.target.value);
  $('exvalue').textContent=v.toFixed(1)+'×';
  updateExaggeration(v);
});

$('launch').addEventListener('click',launch);
$('again').addEventListener('click',flyAgain);
$('mapview').addEventListener('click',()=>setMode(mode==='fpv'?'map':'fpv'));

// "Watch flight": hide the result window and play the flight back.
$('closeResult').addEventListener('click',()=>{
  $('result').style.display='none';
  if(replay.canReplay())replay.start();
});

addEventListener('keydown',e=>{
  if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Space'].includes(e.code))e.preventDefault();
  keys[e.code]=true;
  if(replay.isActive()&&replay.handleKey(e.code))return;   // Space, arrows, Esc and 1-5 belong to the replay
  if(e.code==='Space')(F.state==='ready'?launch():F.state==='ended'&&flyAgain());
  if(e.code==='KeyR')(F.state==='ended'?flyAgain():resetFlight());   // mid-flight R keeps your chosen view
  if(e.code==='KeyM')setMode(mode==='fpv'?'map':'fpv');
  if(e.code==='KeyL'&&roads.hasRoads()){   // show / hide the roads
    roads.toggle();
    $('roadsToggle').checked=roads.isVisible();
  }
  if(e.code==='KeyV')setSound(!audio.isEnabled());
  if(e.code==='KeyH'&&buildings.hasBuildings()){   // show / hide the buildings
    buildings.toggle();
    $('buildingsToggle').checked=buildings.isVisible();
  }
  if(e.code==='KeyT')lift.toggleVisible();   // show / hide the thermal and ridge-lift wisps
});
addEventListener('keyup',e=>{keys[e.code]=false;});
addEventListener('blur',()=>{
  for(const c in keys)keys[c]=false;
});

const totalPts=lakeRings.reduce((s,r)=>s+r.length,0);
status.textContent=`Loaded ${lakeRings.length} lake ring(s) (${totalPts.toLocaleString()} pts) · `
  +(roads.hasRoads()?`${roads.stats.roads.toLocaleString()} roads (${roads.stats.km} km) · `:'roads unavailable · ')
  +(buildings.hasBuildings()?`${buildings.stats.buildings.toLocaleString()} buildings · `:'buildings unavailable · ')
  +`Mapterhorn zoom ${ZOOM} · ${cols*rows} tiles`;

resetFlight();
setMode('fpv');
applyGameModeUI();
panels.refresh();
loading.style.display='none';
if(!records.isTutorialDone())tutorial.start();   // first-time players get the guided flight

const clock = new THREE.Clock();

function animate(){
  requestAnimationFrame(animate);
  const delta=Math.min(clock.getDelta(),.05);
  stepFlight(delta);
  tutorial.update(delta);
  touch.update(F.state);   // shows LAUNCH on the ramp and the steering pads in flight
  audio.update(delta,{
    state:F.state,
    speed:F.speed,
    climb:-F.sinkNet,                  // sinkNet is descent, so negate it for climb rate
    lift:F.lift,
    bank:F.bank/FLY.bankMax
  });

  if(birdEvent){
    const active=birdEvent.update(delta);
    if(!active)birdEvent=null;
  }

  for(const water of waterMeshes){
    water.material.uniforms.time.value+=delta;
  }

  if(replay.isActive())replay.update(delta);
  else updateCamera();

  // Thermals and ridge lift: age them only while flying; wisps cluster around the
  // glider in cockpit view, or around the whole route in map view.
  // During a close-up replay the lift markers cluster around the glider, not the whole route.
  const replayFocus=replay.isActive()?replay.focus():null;
  const replayNear=Boolean(replayFocus&&replayFocus.close);
  lift.update(delta,{
    camera,
    focusX:replayNear?replayFocus.x:mode==='fpv'?F.x:initialTarget.x,
    focusZ:replayNear?replayFocus.z:mode==='fpv'?F.z:initialTarget.z,
    mapView:mode==='map'&&!replayNear,
    advance:F.state==='flying',
    air:F.state==='flying'?F.air:null,
    lift:F.lift
  });

  updateHud();
  renderer.render(scene,camera);
}
animate();

addEventListener('resize',()=>{
  camera.aspect=innerWidth/innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth,innerHeight);
  renderer.setPixelRatio(Math.min(devicePixelRatio,1.7));
});
