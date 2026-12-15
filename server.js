const express = require('express');
const { Pool } = require('pg');
const QRCode = require('qrcode');
const crypto = require('crypto');

const app = express();
app.use(express.json({limit:'2mb'}));
app.use(express.static('public'));
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_URL ? { rejectUnauthorized:false } : false });
const categories = ['Candles','Wax Melts','Room Sprays','Goat Milk Soap','Beeswax Soap','Lotion Bars','Car Diffusers','Cologne','3D Prints','Other Products'];

async function init(){
 await pool.query(`CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY, sku TEXT UNIQUE NOT NULL, barcode TEXT UNIQUE, name TEXT NOT NULL,
  category TEXT NOT NULL, scent TEXT DEFAULT '', quantity INTEGER NOT NULL DEFAULT 0 CHECK(quantity>=0),
  low_stock_threshold INTEGER NOT NULL DEFAULT 5 CHECK(low_stock_threshold>=0),
  unit_cost NUMERIC(12,2) NOT NULL DEFAULT 0, retail_price NUMERIC(12,2) NOT NULL DEFAULT 0,
  notes TEXT DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
 )`);
 await pool.query(`CREATE TABLE IF NOT EXISTS stock_movements (
  id BIGSERIAL PRIMARY KEY, product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  change_qty INTEGER NOT NULL, reason TEXT NOT NULL, note TEXT DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
 )`);
}
const asyncRoute = fn => (req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
app.get('/api/health', asyncRoute(async(req,res)=>{await pool.query('SELECT 1');res.json({ok:true})}));
app.get('/api/categories',(req,res)=>res.json(categories));
app.get('/api/products',asyncRoute(async(req,res)=>{
 const q=(req.query.q||'').trim(); const cat=(req.query.category||'').trim();
 const r=await pool.query(`SELECT * FROM products WHERE ($1='' OR name ILIKE '%'||$1||'%' OR sku ILIKE '%'||$1||'%' OR COALESCE(barcode,'') ILIKE '%'||$1||'%' OR scent ILIKE '%'||$1||'%') AND ($2='' OR category=$2) ORDER BY name`,[q,cat]); res.json(r.rows);
}));
app.get('/api/dashboard',asyncRoute(async(req,res)=>{
 const r=await pool.query(`SELECT COUNT(*)::int products,COALESCE(SUM(quantity),0)::int units,COUNT(*) FILTER(WHERE quantity<=low_stock_threshold)::int low_stock,COALESCE(SUM(quantity*unit_cost),0)::numeric inventory_cost,COALESCE(SUM(quantity*retail_price),0)::numeric retail_value FROM products`);res.json(r.rows[0]);
}));
app.post('/api/products',asyncRoute(async(req,res)=>{
 let {sku,barcode,name,category,scent='',quantity=0,low_stock_threshold=5,unit_cost=0,retail_price=0,notes=''}=req.body;
 if(!name||!category)return res.status(400).json({error:'Product name and category are required.'});
 if(!Number.isInteger(Number(quantity))||Number(quantity)<0)return res.status(400).json({error:'Quantity must be a non-negative whole number.'});
 sku=(sku||('FC-'+crypto.randomBytes(4).toString('hex').toUpperCase())).trim(); const id=crypto.randomUUID();
 const r=await pool.query(`INSERT INTO products(id,sku,barcode,name,category,scent,quantity,low_stock_threshold,unit_cost,retail_price,notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,[id,sku,barcode||null,name.trim(),category,scent,Number(quantity),Number(low_stock_threshold),Number(unit_cost),Number(retail_price),notes]);
 if(Number(quantity)>0)await pool.query(`INSERT INTO stock_movements(product_id,change_qty,reason,note) VALUES($1,$2,'Initial stock','Product created')`,[id,Number(quantity)]);
 res.status(201).json(r.rows[0]);
}));
app.patch('/api/products/:id',asyncRoute(async(req,res)=>{
 const fields=['sku','barcode','name','category','scent','low_stock_threshold','unit_cost','retail_price','notes'];
 const sets=[],vals=[]; for(const f of fields) if(req.body[f]!==undefined){vals.push(req.body[f]===''&&f==='barcode'?null:req.body[f]);sets.push(`${f}=$${vals.length}`)}
 if(!sets.length)return res.status(400).json({error:'No editable fields provided.'}); vals.push(req.params.id);
 const r=await pool.query(`UPDATE products SET ${sets.join(',')},updated_at=NOW() WHERE id=$${vals.length} RETURNING *`,vals); if(!r.rowCount)return res.status(404).json({error:'Product not found.'}); res.json(r.rows[0]);
}));
app.post('/api/products/:id/adjust',asyncRoute(async(req,res)=>{
 const delta=Number(req.body.change_qty), reason=String(req.body.reason||'Manual adjustment').slice(0,100),note=String(req.body.note||'').slice(0,500);
 if(!Number.isInteger(delta)||delta===0)return res.status(400).json({error:'Enter a non-zero whole-number stock adjustment.'});
 const c=await pool.connect();try{await c.query('BEGIN');const p=await c.query('SELECT * FROM products WHERE id=$1 FOR UPDATE',[req.params.id]);if(!p.rowCount){await c.query('ROLLBACK');return res.status(404).json({error:'Product not found.'})}const next=p.rows[0].quantity+delta;if(next<0){await c.query('ROLLBACK');return res.status(400).json({error:'Adjustment would make stock negative.'})}const r=await c.query('UPDATE products SET quantity=$1,updated_at=NOW() WHERE id=$2 RETURNING *',[next,req.params.id]);await c.query('INSERT INTO stock_movements(product_id,change_qty,reason,note) VALUES($1,$2,$3,$4)',[req.params.id,delta,reason,note]);await c.query('COMMIT');res.json(r.rows[0])}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}));
app.delete('/api/products/:id',asyncRoute(async(req,res)=>{const r=await pool.query('DELETE FROM products WHERE id=$1 RETURNING id',[req.params.id]);if(!r.rowCount)return res.status(404).json({error:'Product not found.'});res.json({ok:true})}));
app.get('/api/products/:id/history',asyncRoute(async(req,res)=>{const r=await pool.query('SELECT * FROM stock_movements WHERE product_id=$1 ORDER BY created_at DESC LIMIT 100',[req.params.id]);res.json(r.rows)}));
app.get('/api/products/:id/qr',asyncRoute(async(req,res)=>{const r=await pool.query('SELECT sku,name FROM products WHERE id=$1',[req.params.id]);if(!r.rowCount)return res.status(404).json({error:'Product not found.'});const url=await QRCode.toDataURL(`FCINV:${r.rows[0].sku}`);res.json({dataUrl:url,sku:r.rows[0].sku,name:r.rows[0].name})}));
app.get('/api/export.csv',asyncRoute(async(req,res)=>{const r=await pool.query('SELECT sku,barcode,name,category,scent,quantity,low_stock_threshold,unit_cost,retail_price,notes FROM products ORDER BY category,name');const cols=Object.keys(r.rows[0]||{sku:'',barcode:'',name:'',category:'',scent:'',quantity:'',low_stock_threshold:'',unit_cost:'',retail_price:'',notes:''});const esc=v=>'"'+String(v??'').replace(/"/g,'""')+'"';res.setHeader('Content-Type','text/csv');res.setHeader('Content-Disposition','attachment; filename="forgetful-candles-inventory.csv"');res.send([cols.join(','),...r.rows.map(row=>cols.map(k=>esc(row[k])).join(','))].join('\r\n'))}));
app.use((err,req,res,next)=>{console.error(err);if(err.code==='23505')return res.status(409).json({error:'That SKU or barcode is already assigned to another product.'});res.status(500).json({error:'Something went wrong. Please try again.'})});
const port=process.env.PORT||3000;
init().then(()=>app.listen(port,'0.0.0.0',()=>console.log(`Inventory app listening on ${port}`))).catch(e=>{console.error('Database initialization failed',e);process.exit(1)});
