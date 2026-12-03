import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const LAKE_GEOJSON_URL = 'https://mapsmania.github.io/mapchallenge/lac.geojson';
const lakeResponse = await fetch(LAKE_GEOJSON_URL);
if (!lakeResponse.ok) throw new Error(`Could not load lake GeoJSON: HTTP ${lakeResponse.status}`);
const LAKE_GEOJSON = await lakeResponse.json();
if (!LAKE_GEOJSON.features?.length) throw new Error('The lake GeoJSON contains no features.');

function extractRings(geojson) {
  const rings = [];
  for (const f of geojson.features || []) {
    const g = f.geometry;
    if (!g) continue;
    if (g.type === 'Polygon' && g.coordinates?.[0]) rings.push(g.coordinates[0]);
    else if (g.type === 'MultiPolygon') for (const poly of g.coordinates || []) if (poly?.[0]) rings.push(poly[0]);
  }
  return rings;
}
const lakeRings = extractRings(LAKE_GEOJSON);
if (!lakeRings.length) throw new Error('No polygon ring found in lake GeoJSON.');

const LAUNCH = { name:'Col de la Forclaz', lon:6.2449192, lat:45.8085314, color:0xff9d45 };
const LANDING = { name:'Doussard', lon:6.2230868, lat:45.7817662, color:0x37e3e5 };
const ZOOM = 12;
const TILE_SIZE = 512;
const BASE_ELEVATION = 400;
const LAKE_LEVEL = 447;
const AREA = { minLon:6.09, maxLon:6.29, minLat:45.75, maxLat:45.93 };

/* ───────── FLIGHT TUNING ───────── */
const FLY = {
  startTurnDeg: 30,      // initial heading = bearing to landing zone + this (positive = more towards the lake/west)
  speedMin: 24, speedMax: 38,    // m/s at trim 0 (slow) … trim 1 (fast)
  sinkBase: 3.4, sinkFast: 2.4,  // m/s: sink = base + fast·trim² (+ extra when banked)
  bankMax: 0.6,          // rad (~34°)
  turnRate: 0.55,        // rad/s per rad of bank
  lzRadius: 150,         // metres counted as a "perfect" landing
  launchBoost: 25,       // metres gained while pushing off the ramp (first 3 s)
  clearGlide: 6,         // glide ratio used to pick a launch heading that clears the terrain
  clearMargin: 20        // metres of clearance required along that test glide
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
scene.background = new THREE.Color(0x9bb9c3);
scene.fog = new THREE.Fog(0x9bb9c3, 22000, 52000);
const camera = new THREE.PerspectiveCamera(48,innerWidth/innerHeight,1,120000);
scene.add(camera);                       // camera carries the cockpit wing, so it must be in the scene
const controls = new OrbitControls(camera,renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = .055;
controls.maxPolarAngle = Math.PI*.49;
controls.minDistance = 250;
controls.maxDistance = 45000;

scene.add(new THREE.HemisphereLight(0xd9efff,0x4c5548,2.0));
const sun = new THREE.DirectionalLight(0xffedcf,2.1);
sun.position.set(-8000,14000,6000); scene.add(sun);

function tileX(lon,z){return (lon+180)/360*Math.pow(2,z)}
function tileY(lat,z){const r=THREE.MathUtils.degToRad(lat);return (1-Math.asinh(Math.tan(r))/Math.PI)/2*Math.pow(2,z)}
function pixelXY(lon,lat,z){
  const n=Math.pow(2,z)*TILE_SIZE;
  const r=THREE.MathUtils.degToRad(lat);
  return {x:(lon+180)/360*n, y:(1-Math.asinh(Math.tan(r))/Math.PI)/2*n};
}

const xMin=Math.floor(tileX(AREA.minLon,ZOOM)), xMax=Math.floor(tileX(AREA.maxLon,ZOOM));
const yMin=Math.floor(tileY(AREA.maxLat,ZOOM)), yMax=Math.floor(tileY(AREA.minLat,ZOOM));
const cols=xMax-xMin+1, rows=yMax-yMin+1;
const mosaic=document.createElement('canvas');
mosaic.width=cols*TILE_SIZE; mosaic.height=rows*TILE_SIZE;
const ctx=mosaic.getContext('2d',{willReadFrequently:true});
let loaded=0;

async function loadTile(x,y){
  const url=`https://tiles.mapterhorn.com/${ZOOM}/${x}/${y}.webp`;
  const img=new Image(); img.crossOrigin='anonymous'; img.src=url;
  await img.decode();
  ctx.drawImage(img,(x-xMin)*TILE_SIZE,(y-yMin)*TILE_SIZE,TILE_SIZE,TILE_SIZE);
  loaded++; loadtext.textContent=`Loading Mapterhorn elevation tiles… ${loaded}/${cols*rows}`;
}
for(let y=yMin;y<=yMax;y++) for(let x=xMin;x<=xMax;x++) await loadTile(x,y);

const imageData=ctx.getImageData(0,0,mosaic.width,mosaic.height);
const pixels=imageData.data;
const centerLon=(AREA.minLon+AREA.maxLon)/2, centerLat=(AREA.minLat+AREA.maxLat)/2;
const centerPx=pixelXY(centerLon,centerLat,ZOOM);
const worldMeters=2*Math.PI*6378137*Math.cos(THREE.MathUtils.degToRad(centerLat));
const metersPerPixel=worldMeters/(Math.pow(2,ZOOM)*TILE_SIZE);

function localXY(lon,lat){
  const p=pixelXY(lon,lat,ZOOM);
  return {x:(p.x-centerPx.x)*metersPerPixel, z:(p.y-centerPx.y)*metersPerPixel};
}
function pixelAt(lon,lat){
  const p=pixelXY(lon,lat,ZOOM);
  return {x:p.x-xMin*TILE_SIZE, y:p.y-yMin*TILE_SIZE};
}
function elevationAtPixel(px,py){
  const x=THREE.MathUtils.clamp(Math.round(px),0,mosaic.width-1);
  const y=THREE.MathUtils.clamp(Math.round(py),0,mosaic.height-1);
  const i=(y*mosaic.width+x)*4;
  return pixels[i]*256+pixels[i+1]+pixels[i+2]/256-32768;
}
function elevationAt(lon,lat){const p=pixelAt(lon,lat);return elevationAtPixel(p.x,p.y)}

// Bilinear ground height at scene (x,z) — real metres AMSL, NaN outside the loaded tiles
function groundAt(x,z){
  const px=x/metersPerPixel+centerPx.x-xMin*TILE_SIZE, py=z/metersPerPixel+centerPx.y-yMin*TILE_SIZE;
  if(px<1||py<1||px>mosaic.width-2||py>mosaic.height-2) return NaN;
  const x0=Math.floor(px),y0=Math.floor(py),fx=px-x0,fy=py-y0,e=elevationAtPixel;
  return e(x0,y0)*(1-fx)*(1-fy)+e(x0+1,y0)*fx*(1-fy)+e(x0,y0+1)*(1-fx)*fy+e(x0+1,y0+1)*fx*fy;
}
function sceneToLonLat(x,z){
  const n=Math.pow(2,ZOOM)*TILE_SIZE, gx=x/metersPerPixel+centerPx.x, gy=z/metersPerPixel+centerPx.y;
  return {lon:gx/n*360-180, lat:THREE.MathUtils.radToDeg(Math.atan(Math.sinh(Math.PI*(1-2*gy/n))))};
}
function inLake(x,z){
  const {lon,lat}=sceneToLonLat(x,z);
  for(const r of lakeRings){
    let inside=false;
    for(let i=0,j=r.length-1;i<r.length;j=i++){
      const [xi,yi]=r[i],[xj,yj]=r[j];
      if((yi>lat)!==(yj>lat)&&lon<(xj-xi)*(lat-yi)/(yj-yi)+xi) inside=!inside;
    }
    if(inside) return true;
  }
  return false;
}

let exaggeration=1.6;
const step=2;
const segX=Math.floor((mosaic.width-1)/step), segY=Math.floor((mosaic.height-1)/step);
const positions=new Float32Array((segX+1)*(segY+1)*3);
const colors=new Float32Array(positions.length);
const heights=new Float32Array((segX+1)*(segY+1));
const indices=[];

function terrainColor(h){
  const c=new THREE.Color();
  if(h<650)c.set('#54745b');
  else if(h<1050)c.lerpColors(new THREE.Color('#54745b'),new THREE.Color('#8a966c'),(h-650)/400);
  else if(h<1550)c.lerpColors(new THREE.Color('#8a966c'),new THREE.Color('#77786c'),(h-1050)/500);
  else if(h<2100)c.lerpColors(new THREE.Color('#77786c'),new THREE.Color('#b0b1a8'),(h-1550)/550);
  else c.set('#d8ddd9');
  return c;
}

let k=0;
for(let gy=0;gy<=segY;gy++){
  const py=Math.min(gy*step,mosaic.height-1);
  for(let gx=0;gx<=segX;gx++){
    const px=Math.min(gx*step,mosaic.width-1);
    const h=elevationAtPixel(px,py);
    const globalX=xMin*TILE_SIZE+px, globalY=yMin*TILE_SIZE+py;
    positions[k*3]=(globalX-centerPx.x)*metersPerPixel;
    positions[k*3+1]=(h-BASE_ELEVATION)*exaggeration;
    positions[k*3+2]=(globalY-centerPx.y)*metersPerPixel;
    heights[k]=h;
    const col=terrainColor(h);
    colors[k*3]=col.r;colors[k*3+1]=col.g;colors[k*3+2]=col.b;
    k++;
  }
}
for(let y=0;y<segY;y++)for(let x=0;x<segX;x++){
  const a=y*(segX+1)+x,b=a+1,c=a+segX+1,d=c+1;
  indices.push(a,c,b,b,c,d);
}

const terrainGeometry=new THREE.BufferGeometry();
terrainGeometry.setAttribute('position',new THREE.BufferAttribute(positions,3));
terrainGeometry.setAttribute('color',new THREE.BufferAttribute(colors,3));
terrainGeometry.setIndex(indices);
terrainGeometry.computeVertexNormals();
const terrain=new THREE.Mesh(terrainGeometry,new THREE.MeshStandardMaterial({vertexColors:true,roughness:1,metalness:0}));
terrain.frustumCulled=false;
scene.add(terrain);

function makeLabel(text,color){
  const c=document.createElement('canvas'); c.width=512;c.height=128;
  const g=c.getContext('2d');
  g.fillStyle='rgba(5,17,23,.82)';g.strokeStyle=color;g.lineWidth=5;
  g.beginPath();g.roundRect(8,8,496,112,22);g.fill();g.stroke();
  g.font='bold 34px system-ui';g.fillStyle='#f2fbfc';g.textAlign='center';g.textBaseline='middle';g.fillText(text,256,65);
  const tex=new THREE.CanvasTexture(c);tex.colorSpace=THREE.SRGBColorSpace;
  const sprite=new THREE.Sprite(new THREE.SpriteMaterial({map:tex,transparent:true,depthTest:false}));
  sprite.scale.set(450,112,1);sprite.renderOrder=10;return sprite;
}

function addMarker(point){
  const p=localXY(point.lon,point.lat), h=elevationAt(point.lon,point.lat);
  const group=new THREE.Group();group.position.set(p.x,(h-BASE_ELEVATION)*exaggeration,p.z);scene.add(group);
  const mat=new THREE.MeshStandardMaterial({color:point.color,emissive:point.color,emissiveIntensity:.55});
  const pin=new THREE.Mesh(new THREE.CylinderGeometry(6,10,95,10),mat);pin.position.y=48;group.add(pin);
  const orb=new THREE.Mesh(new THREE.SphereGeometry(20,16,12),mat);orb.position.y=102;group.add(orb);
  const label=makeLabel(point.name,point.name.includes('Forclaz')?'#ff9d45':'#37e3e5');
  label.position.set(0,220,0);group.add(label);
  return {group,point};
}
const launchMarker=addMarker(LAUNCH);
const landingMarker=addMarker(LANDING);

// Landing-zone ring + light beam so Doussard is easy to spot from the air
{
  const ring=new THREE.Mesh(new THREE.RingGeometry(FLY.lzRadius-12,FLY.lzRadius,64).rotateX(-Math.PI/2),
    new THREE.MeshBasicMaterial({color:0x37e3e5,side:THREE.DoubleSide,transparent:true,opacity:.9}));
  ring.position.y=4; landingMarker.group.add(ring);
  const beam=new THREE.Mesh(new THREE.CylinderGeometry(30,30,900,16,1,true),
    new THREE.MeshBasicMaterial({color:0x37e3e5,transparent:true,opacity:.18,side:THREE.DoubleSide,depthWrite:false}));
  beam.position.y=450; landingMarker.group.add(beam);
}

const lakeGroup=new THREE.Group();


const waterUniforms = {
  uTime: { value: 0 }
};

const waterMaterial = new THREE.ShaderMaterial({
  uniforms: waterUniforms,
  side: THREE.DoubleSide,

  vertexShader: `
    varying vec3 vWorldPosition;

    void main() {
      vec4 worldPosition = modelMatrix * vec4(position, 1.0);
      vWorldPosition = worldPosition.xyz;

      gl_Position = projectionMatrix * viewMatrix * worldPosition;
    }
  `,

  fragmentShader: `
    uniform float uTime;

    varying vec3 vWorldPosition;

    float wave(vec2 p) {
      float a = sin(p.x * 0.035 + uTime * 0.65);
      float b = sin(p.y * 0.052 - uTime * 0.45);
      float c = sin((p.x + p.y) * 0.022 + uTime * 0.35);
      float d = sin((p.x - p.y) * 0.065 - uTime * 0.55);

      return a * 0.45 + b * 0.3 + c * 0.5 + d * 0.18;
    }

    void main() {
      vec2 p = vWorldPosition.xz;

      // Procedural wave normal
      float e = 1.5;

      float dx = wave(p + vec2(e, 0.0))
               - wave(p - vec2(e, 0.0));

      float dz = wave(p + vec2(0.0, e))
               - wave(p - vec2(0.0, e));

      vec3 normal = normalize(vec3(-dx * 0.12, 1.0, -dz * 0.12));

      // Camera-dependent reflection
      vec3 viewDir = normalize(cameraPosition - vWorldPosition);

      float fresnel = pow(
        1.0 - max(dot(normal, viewDir), 0.0),
        3.0
      );

      // Deep water and turquoise variation
      float variation = wave(p * 0.8) * 0.5 + 0.5;

      vec3 deepBlue = vec3(0.012, 0.12, 0.22);
      vec3 turquoise = vec3(0.025, 0.34, 0.40);

      vec3 waterColour = mix(deepBlue, turquoise, variation * 0.55);

      // Directional sunlight
      vec3 sunDir = normalize(vec3(-0.4, 0.75, 0.3));
      vec3 halfDir = normalize(sunDir + viewDir);

      float specular = pow(
        max(dot(normal, halfDir), 0.0),
        100.0
      );

      float glint = specular * 0.8;

      // Soft sky reflection
      vec3 reflection = vec3(0.35, 0.55, 0.62) * fresnel * 0.45;

      vec3 finalColour = waterColour + reflection;
      finalColour += vec3(0.85, 0.95, 1.0) * glint;

      gl_FragColor = vec4(finalColour, 1.0);

      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }
  `
});

 THREE.MeshStandardMaterial({color:0x168eb0,roughness:.24,metalness:.12,transparent:true,opacity:.92,side:THREE.DoubleSide});
const outlineMat = new THREE.LineBasicMaterial({
  color: 0x8cecff,
  transparent: true,
  opacity: 0.12
});
for(const ring of lakeRings){
  if(ring.length<3)continue;
  const shape=new THREE.Shape();
  ring.forEach(([lon,lat],i)=>{const p=localXY(lon,lat);if(i===0)shape.moveTo(p.x,-p.z);else shape.lineTo(p.x,-p.z);});
  shape.closePath();
  const wg=new THREE.ShapeGeometry(shape);wg.rotateX(-Math.PI/2);
  const mesh=new THREE.Mesh(wg,waterMaterial);mesh.renderOrder=2;lakeGroup.add(mesh);
  const pts=ring.map(([lon,lat])=>{const p=localXY(lon,lat);return new THREE.Vector3(p.x,1,p.z)});
  lakeGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts),outlineMat));
}
lakeGroup.position.y=(LAKE_LEVEL-BASE_ELEVATION)*exaggeration;
scene.add(lakeGroup);

/* ───────── Glider (external view, nose = +z) ───────── */
const glider=new THREE.Group();
const wingGeo=new THREE.BufferGeometry();
wingGeo.setAttribute('position',new THREE.Float32BufferAttribute([-95,0,-20,95,0,-20,0,8,34],3));
wingGeo.setIndex([0,2,1]);wingGeo.computeVertexNormals();
glider.add(new THREE.Mesh(wingGeo,new THREE.MeshStandardMaterial({color:0x26333b,side:THREE.DoubleSide,roughness:.7})));
const keel=new THREE.Mesh(new THREE.CylinderGeometry(2,2,58,6),new THREE.MeshStandardMaterial({color:0xffa14a}));
keel.rotation.x=Math.PI/2;keel.position.set(0,-8,5);glider.add(keel);
glider.rotation.order='YXZ';
scene.add(glider);

/* ───────── Cockpit (child of camera): wing overhead + control bar ───────── */
const cockpit=new THREE.Group();
{
  const wg=new THREE.BufferGeometry();
  wg.setAttribute('position',new THREE.Float32BufferAttribute([0,2.3,-6.5,-4.6,1.9,-0.6,4.6,1.9,-0.6],3));
  wg.setIndex([0,1,2]);
  cockpit.add(new THREE.Mesh(wg,new THREE.MeshBasicMaterial({color:0xff9d45,side:THREE.DoubleSide})));
  const dark=new THREE.MeshBasicMaterial({color:0x1b2328});
  const bar=new THREE.Mesh(new THREE.CylinderGeometry(.035,.035,1.7,8).rotateZ(Math.PI/2),dark);bar.position.set(0,-.62,-1.3);cockpit.add(bar);
  for(const s of [-1,1]){
    const up=new THREE.Mesh(new THREE.CylinderGeometry(.03,.03,2.7,6),dark);
    up.position.set(s*.85,.72,-1.1);up.rotation.z=-s*.1;cockpit.add(up);
  }
}
camera.add(cockpit);

/* ───────── Flight state ───────── */
const launchLocal=localXY(LAUNCH.lon,LAUNCH.lat), landingLocal=localXY(LANDING.lon,LANDING.lat);
const launchGround=elevationAt(LAUNCH.lon,LAUNCH.lat), landingGround=elevationAt(LANDING.lon,LANDING.lat);
const bearingTo=(ax,az,bx,bz)=>Math.atan2(bx-ax,-(bz-az));          // radians clockwise from north (north = −z)
const startBearing=bearingTo(launchLocal.x,launchLocal.z,landingLocal.x,landingLocal.z)+THREE.MathUtils.degToRad(FLY.startTurnDeg);
const sy=alt=>(alt-BASE_ELEVATION)*exaggeration;                    // real altitude → scene Y

const F={state:'ready',x:0,z:0,alt:0,bearing:0,bank:0,trim:.5,t:0,speed:0,sink:0,agl:0,trailT:0};
const keys={};
const trailMax=4000, trailPos=new Float32Array(trailMax*3);
const trailGeo=new THREE.BufferGeometry();
trailGeo.setAttribute('position',new THREE.BufferAttribute(trailPos,3));trailGeo.setDrawRange(0,0);
const trail=new THREE.Line(trailGeo,new THREE.LineBasicMaterial({color:0xffd08a}));trail.frustumCulled=false;scene.add(trail);
let trailN=0;

const $=id=>document.getElementById(id);
let mode='fpv';

function setMode(m){
  mode=m;
  controls.enabled=m==='map';
  cockpit.visible=m==='fpv';
  glider.visible=m==='map';
  camera.fov=m==='fpv'?70:48;camera.updateProjectionMatrix();
  if(m==='map'){camera.position.copy(initialCam);controls.target.copy(initialTarget);controls.update();}
}
// Pick the heading closest to the desired one whose test glide (from launch + boost) clears the terrain for 2.5 km
function pickBearing(){
  const a0=launchGround+2+FLY.launchBoost;
  const clear=b=>{
    for(let d=60;d<=2500;d+=60){
      const g=groundAt(launchLocal.x+Math.sin(b)*d,launchLocal.z-Math.cos(b)*d);
      if(!Number.isNaN(g)&&a0-d/FLY.clearGlide-g<FLY.clearMargin)return false;
    }
    return true;
  };
  let best=null;
  for(let deg=0;deg<=180;deg+=5)for(const sgn of [1,-1]){
    const b=startBearing+THREE.MathUtils.degToRad(deg*sgn);
    if(clear(b)){best=b;break;}
  }
  return best??startBearing;
}
function resetFlight(){
  F.state='ready';F.x=launchLocal.x;F.z=launchLocal.z;F.alt=launchGround+2;F.bearing=pickBearing();
  F.bank=0;F.trim=.5;F.t=0;F.speed=0;F.sink=0;trailN=0;trailGeo.setDrawRange(0,0);
  $('result').style.display='none';$('ready').style.display='block';$('launch').disabled=false;
}
function launch(){
  if(F.state!=='ready')return;
  F.state='flying';$('ready').style.display='none';$('launch').disabled=true;
}
function finish(title,text){
  F.state='ended';$('rTitle').textContent=title;$('rText').textContent=text;$('result').style.display='grid';
}
function land(){
  const d=Math.round(Math.hypot(F.x-landingLocal.x,F.z-landingLocal.z));
  const g=a=>groundAt(F.x+a[0],F.z+a[1]);
  const slope=Math.hypot(g([30,0])-g([-30,0]),g([0,30])-g([0,-30]))/60;
  const time=`Flight time ${Math.round(F.t)} s.`;
  if(inLake(F.x,F.z)) finish('Splashdown!',`You ditched in the lake, ${d} m from the landing zone. ${time}`);
  else if(slope>0.45) finish('Crash landing',`You hit a steep hillside, ${d} m from the landing zone. ${time}`);
  else if(d<FLY.lzRadius) finish('Perfect landing',`Touched down ${d} m from the Doussard target. ${time}`);
  else if(d<400) finish('Good landing',`Safe on the ground ${d} m from the landing zone. ${time}`);
  else finish('Landed off-field',`Safe, but ${d} m from the Doussard landing zone. ${time}`);
}

function stepFlight(dt){
  if(F.state!=='flying')return;
  F.t+=dt;
  const ramp=Math.min(1,F.t/2.5), ease=ramp*ramp*(3-2*ramp);
  const steer=(keys.ArrowRight?1:0)-(keys.ArrowLeft?1:0);
  F.bank+=(steer*FLY.bankMax-F.bank)*Math.min(1,dt*2.5);
  F.trim=THREE.MathUtils.clamp(F.trim+((keys.ArrowDown?1:0)-(keys.ArrowUp?1:0))*.6*dt,0,1);
  const vTarget=FLY.speedMin+(FLY.speedMax-FLY.speedMin)*F.trim;
  F.speed=8+(vTarget-8)*ease;
  F.sink=(FLY.sinkBase+FLY.sinkFast*F.trim*F.trim+.9*Math.pow(F.bank/FLY.bankMax,2))*ease;
  F.bearing+=F.bank*FLY.turnRate*dt;
  F.x+=Math.sin(F.bearing)*F.speed*dt;
  F.z-=Math.cos(F.bearing)*F.speed*dt;
  F.alt-=F.sink*dt;
  if(F.t<3)F.alt+=FLY.launchBoost/3*dt;          // push-off from the ramp

  let ground=groundAt(F.x,F.z);
  if(Number.isNaN(ground)){finish('Out of bounds','You left the flight zone.');return;}
  if(F.alt-ground<60&&inLake(F.x,F.z))ground=LAKE_LEVEL;
  F.agl=F.alt-ground;
  if(F.t<3.5&&F.agl<2){F.alt=ground+2;F.agl=2;}
  else if(F.agl<1.5){F.alt=ground+1.5;land();}

  F.trailT+=dt;
  if(F.trailT>.25&&trailN<trailMax){F.trailT=0;trailPos.set([F.x,sy(F.alt),F.z],trailN*3);trailN++;trailGeo.setDrawRange(0,trailN);trailGeo.attributes.position.needsUpdate=true;}
}

function updateCamera(){
  const y=sy(F.alt);
  glider.position.set(F.x,y+4,F.z);
  glider.rotation.set(0,Math.PI-F.bearing,F.bank);
  if(mode==='fpv'){
    const pitch=F.state==='flying'?-Math.atan2(F.sink*exaggeration,Math.max(F.speed,1))-.04:-.04;
    camera.position.set(F.x,y,F.z);
    camera.rotation.set(pitch,-F.bearing,-F.bank,'YXZ');
  }else controls.update();
}

function updateHud(){
  const dist=Math.hypot(F.x-landingLocal.x,F.z-landingLocal.z), hAbove=F.alt-landingGround;
  $('fAlt').textContent=Math.round(F.alt)+' m';
  $('fAgl').textContent=Math.round(F.agl||F.alt-launchGround)+' m';
  $('fSpd').textContent=Math.round(F.speed*3.6)+' km/h';
  $('fSink').textContent=F.sink.toFixed(1)+' m/s';
  $('fDist').textContent=(dist/1000).toFixed(2)+' km';
  const need=dist/Math.max(hAbove,1), have=F.state==='flying'?F.speed/Math.max(F.sink,.1):0;
  const r=$('reach');
  if(F.state==='flying'){r.textContent=have>need*1.05?'✓ in range':'✗ too far';r.style.color=have>need*1.05?'#6ee7a0':'#ff8a7a';}else r.textContent='';
  const rel=bearingTo(F.x,F.z,landingLocal.x,landingLocal.z)-F.bearing;
  $('navArrow').style.transform=`rotate(${rel}rad)`;
}

/* ───────── Initial map-view camera + UI ───────── */
const initialTarget=new THREE.Vector3((launchLocal.x+landingLocal.x)*0.5,sy(LAKE_LEVEL)+200,(launchLocal.z+landingLocal.z)*0.5);
const initialCam=new THREE.Vector3(initialTarget.x-3500,initialTarget.y+6500,initialTarget.z+9500);

function updateExaggeration(value){
  exaggeration=value;
  const arr=terrainGeometry.attributes.position.array;
  for(let i=0;i<heights.length;i++)arr[i*3+1]=(heights[i]-BASE_ELEVATION)*exaggeration;
  terrainGeometry.attributes.position.needsUpdate=true;
  terrainGeometry.computeVertexNormals();
  lakeGroup.position.y=(LAKE_LEVEL-BASE_ELEVATION)*exaggeration;
  for(const m of [launchMarker,landingMarker])m.group.position.y=(elevationAt(m.point.lon,m.point.lat)-BASE_ELEVATION)*exaggeration;
}
$('exaggeration').addEventListener('input',e=>{const v=Number(e.target.value);$('exvalue').textContent=v.toFixed(1)+'×';updateExaggeration(v);});
$('launch').addEventListener('click',launch);
$('again').addEventListener('click',resetFlight);
$('mapview').addEventListener('click',()=>setMode(mode==='fpv'?'map':'fpv'));
addEventListener('keydown',e=>{
  if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Space'].includes(e.code))e.preventDefault();
  keys[e.code]=true;
  if(e.code==='Space')(F.state==='ready'?launch():F.state==='ended'&&resetFlight());
  if(e.code==='KeyR')resetFlight();
  if(e.code==='KeyM')setMode(mode==='fpv'?'map':'fpv');
});
addEventListener('keyup',e=>{keys[e.code]=false;});
addEventListener('blur',()=>{for(const c in keys)keys[c]=false;});

const totalPts=lakeRings.reduce((s,r)=>s+r.length,0);
status.textContent=`Loaded ${lakeRings.length} lake ring(s) (${totalPts.toLocaleString()} pts) · Mapterhorn zoom ${ZOOM} · ${cols*rows} tiles`;
resetFlight();setMode('fpv');
loading.style.display='none';

const clock=new THREE.Clock();
function animate(){
  requestAnimationFrame(animate);
  stepFlight(Math.min(clock.getDelta(),.05));
  updateCamera();updateHud();
  renderer.render(scene,camera);
  waterUniforms.uTime.value = clock.elapsedTime;
}
animate();
addEventListener('resize',()=>{
  camera.aspect=innerWidth/innerHeight;camera.updateProjectionMatrix();
  renderer.setSize(innerWidth,innerHeight);renderer.setPixelRatio(Math.min(devicePixelRatio,1.7));
});
