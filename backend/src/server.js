const http = require('http');
const fs = require('fs');
const path = require('path');
const PORT = process.env.PORT || 3000;
const { issueOtp, verifyOtp, createToken, verifyToken, getOtpProviderStatus, AuthError } = require('./auth');
const { getDb } = require('./db');
const { listDoctors, listAdminDoctors, createDoctor, listAppointments, updateAppointmentStatus, getDoctorByPhone, listDoctorAppointments, updateDoctorAppointmentStatus } = require('./repository');
const { listFamilyMembers, createFamilyMember, revokeFamilyMember, listFamilyConsentRequests, verifyAdultFamilyMemberConsent, createDoctorAvailabilitySlot, listDoctorAvailabilitySlots, listPublicDoctorAvailability, cancelDoctorAvailabilitySlot, createAppointment } = require('./family_availability_repository');
const { listPrescriptions, createPrescription, listHealthRecords, createHealthRecord } = require('./phase3_repository');
const { listLabOrders, listAdminLabOrders, createLabOrder, updateLabOrderAmount, updateLabOrderStatus } = require('./phase4_repository');
const { listPayments, getPaymentById, findPaymentByProviderOrderId, setProviderOrderId, createPayment, createPaymentForLabOrder, updatePaymentStatus } = require('./phase5_payment_repository');
const { createPaymentGatewayOrder, getPaymentProviderStatus, verifyRazorpayCheckout } = require('./payment_gateway');
const { getWebhookSecret, verifyWebhookSignature, parseWebhookEvent, normalizeRazorpayPaymentEvent } = require('./payment_webhook');
const { isAuthorizedPaymentStatusUpdate } = require('./payment_status_authorization');
const isAuthorizedAdmin = req => isAuthorizedPaymentStatusUpdate(req.headers, process.env.ADMIN_API_TOKEN || process.env.PAYMENT_STATUS_ADMIN_TOKEN);
const { validateCoordinates, emergencyResponse } = require('./phase6_emergency');
const { listNearbyHospitals } = require('./phase6_hospital_repository');
const { status: whatsappStatus, sendWhatsApp } = require('./whatsapp');
const { getAiStatus, generateSymptomGuidance } = require('./ai');
const { verifyAdminCredentials, createAdminToken, createDoctorToken, verifyRoleToken } = require('./roles');
const { handlePharmacyRoute } = require('./pharmacy_routes');
const { handleInsuranceRoute } = require('./insurance_routes');
const { getIntegrationReadiness } = require('./integration_readiness');
const { consumeAuthRateLimit, getTrustedClientIp } = require('./auth_rate_limit');
const { getTinyFishStatus, runTinyFishAutomation, TinyFishError } = require('./tinyfish');

const configuredOrigins = (process.env.CORS_ALLOWED_ORIGINS || '').split(',').map(v => v.trim()).filter(Boolean);
const isAllowedOrigin = origin => !origin || configuredOrigins.includes(origin) || (['development','test'].includes(process.env.NODE_ENV) && (configuredOrigins.includes('*') || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)));
const send=(res,code,data,req)=>{const origin=req?.headers?.origin;if(isAllowedOrigin(origin)){res.setHeader('Access-Control-Allow-Origin',origin||'*');if(origin)res.setHeader('Vary','Origin');}res.setHeader('Access-Control-Allow-Methods','GET,POST,PATCH,OPTIONS');res.setHeader('Access-Control-Allow-Headers','Content-Type,Authorization,X-Razorpay-Signature');res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(data));};
const parseBody=(req,done)=>{let body='';req.on('data',c=>body+=c);req.on('end',()=>{try{done(null,JSON.parse(body||'{}'));}catch(e){done(e);}});};
const parseRawBody=(req,done)=>{const chunks=[];req.on('data',c=>chunks.push(Buffer.isBuffer(c)?c:Buffer.from(c)));req.on('end',()=>done(null,Buffer.concat(chunks)));req.on('error',done);};
const getAuthToken=(req)=>{const header=req.headers.authorization||'';return header.startsWith('Bearer ')?header.slice(7):null;};
const requireAdmin=(req,res)=>{const payload=verifyRoleToken(getAuthToken(req),'admin');if(!payload){send(res,401,{error:'Admin authentication required'},req);return null;}return payload;};
const requireAuth=(req,res)=>{const payload=verifyToken(getAuthToken(req));if(!payload){send(res,401,{error:'Authentication required'},req);return null;}return payload;};
const AUTH_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
async function enforceAuthRateLimit(req,res,namespace,identifier,limit){
  try{
    const outcome=await consumeAuthRateLimit({
      namespace,
      identifier,
      limit,
      windowMs:AUTH_RATE_LIMIT_WINDOW_MS
    });
    if(!outcome.allowed){
      send(res,429,{
        error:'Too many authentication attempts. Please try again later.',
        retryAfterSeconds:outcome.retryAfterSeconds
      },req);
      return false;
    }
    return true;
  }catch(_error){
    // Fail closed in Staging/Production if the shared PostgreSQL limiter is unavailable.
    send(res,503,{error:'Authentication protection is temporarily unavailable'},req);
    return false;
  }
}
const server=http.createServer(async(req,res)=>{
  if(req.method==='OPTIONS') return send(res,204,{},req);
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const insuranceHandled = await handleInsuranceRoute(req, res, url, { send: (status, body) => send(res, status, body, req) });
  if (insuranceHandled || res.writableEnded) return;
  // Serve the shared role portal from a fixed file path; never accept a user-controlled file path.
  if(req.method==='GET' && (url.pathname==='/portal' || url.pathname==='/portal/')){
    const portalFile=path.resolve(__dirname,'../../web/portal.html');
    if(fs.existsSync(portalFile) && fs.statSync(portalFile).isFile()){
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','X-Content-Type-Options':'nosniff','Cache-Control':'no-store'});
      return fs.createReadStream(portalFile).pipe(res);
    }
    return send(res,503,{error:'Role portal unavailable'},req);
  }
  // Serve only the existing, fixed admin entry point. No user-controlled file path is accepted.
  if(req.method==='GET' && url.pathname==='/admin'){
    const adminFile=path.resolve(__dirname,'../../admin-panel/index.html');
    if(fs.existsSync(adminFile) && fs.statSync(adminFile).isFile()){
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','X-Content-Type-Options':'nosniff','Cache-Control':'no-store'});
      return fs.createReadStream(adminFile).pipe(res);
    }
    return send(res,503,{error:'Admin panel unavailable'},req);
  }
  if(req.method==='GET' && (url.pathname==='/doctor' || url.pathname==='/doctor/')){
    const doctorFile=path.resolve(__dirname,'../../doctor-panel/index.html');
    if(fs.existsSync(doctorFile) && fs.statSync(doctorFile).isFile()){
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','X-Content-Type-Options':'nosniff','Cache-Control':'no-store'});
      return fs.createReadStream(doctorFile).pipe(res);
    }
    return send(res,503,{error:'Doctor panel unavailable'},req);
  }
  if(req.method==='GET' && url.pathname.startsWith('/doctor/')){
    const assetName=url.pathname.slice('/doctor/'.length);
    const doctorAssets={
      'app.js':{file:'app.js',type:'text/javascript; charset=utf-8'},
      'health-record.js':{file:'health-record.js',type:'text/javascript; charset=utf-8'},
      'styles.css':{file:'styles.css',type:'text/css; charset=utf-8'}
    };
    const asset=doctorAssets[assetName];
    if(!asset) return send(res,404,{error:'Not found'},req);
    const assetFile=path.resolve(__dirname,'../../doctor-panel',asset.file);
    if(!fs.existsSync(assetFile) || !fs.statSync(assetFile).isFile()) return send(res,404,{error:'Not found'},req);
    res.writeHead(200,{'Content-Type':asset.type,'X-Content-Type-Options':'nosniff','Cache-Control':'no-cache'});
    return fs.createReadStream(assetFile).pipe(res);
  }
  if(req.method==='GET' && (url.pathname==='/' || url.pathname.startsWith('/web/'))){
    const relative=url.pathname==='/'?'index.html':url.pathname.replace(/^\/web\//,'');
    const file=path.join(__dirname,'../../web',relative);
    if(file.startsWith(path.join(__dirname,'../../web')) && fs.existsSync(file) && fs.statSync(file).isFile()){
      const ext=path.extname(file).toLowerCase();
      const types={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.json':'application/json'};
      res.writeHead(200,{'Content-Type':types[ext]||'application/octet-stream'}); return fs.createReadStream(file).pipe(res);
    }
  }
  if(url.pathname==='/api/admin/tinyfish/status'&&req.method==='GET'){
    const admin=requireAdmin(req,res);if(!admin)return;
    return send(res,200,getTinyFishStatus(),req);
  }
  if(url.pathname==='/api/admin/tinyfish/run'&&req.method==='POST')return parseBody(req,async(err,data)=>{
    const admin=requireAdmin(req,res);if(!admin)return;
    if(err)return send(res,400,{error:'Invalid JSON'},req);
    if(!await enforceAuthRateLimit(req,res,'tinyfish:admin',String(admin.sub),5))return;
    try{
      const result=await runTinyFishAutomation({url:data.url,goal:data.goal});
      return send(res,200,result,req);
    }catch(error){
      if(error instanceof TinyFishError)return send(res,error.statusCode,{error:error.message},req);
      return send(res,502,{error:'TinyFish automation failed'},req);
    }
  });
  if(url.pathname==='/api/ai/status'&&req.method==='GET')return send(res,200,getAiStatus(),req);
  if(url.pathname==='/api/ai/symptom-guidance'&&req.method==='POST')return parseBody(req,async(err,data)=>{if(err)return send(res,400,{error:'Invalid JSON'},req);if(!data.symptoms||typeof data.symptoms!=='string')return send(res,422,{error:'symptoms is required'},req);try{const result=await generateSymptomGuidance(data.symptoms);return send(res,result.configured?200:503,result,req);}catch(e){return send(res,502,{error:'AI provider request failed'},req);}});
  if(url.pathname==='/api/notifications/whatsapp/status'&&req.method==='GET')return send(res,200,whatsappStatus(),req);
  if(url.pathname==='/api/notifications/whatsapp'&&req.method==='POST')return parseBody(req,async(err,data)=>{
    const auth=requireAuth(req,res); if(!auth)return;
    if(err)return send(res,400,{error:'Invalid JSON'},req);
    if(!data.to||!data.text||!data.event)return send(res,422,{error:'to, text and event are required'},req);
    return send(res,whatsappStatus().configured?200:503,await sendWhatsApp({to:data.to,text:data.text,event:data.event}),req);
  });
  if(url.pathname==='/health') return send(res,200,{ok:true,service:'Ayansha Health Care'},req);

  if(url.pathname==='/api/family-members'&&req.method==='GET'){
    const auth=requireAuth(req,res);if(!auth)return;
    try{
      const rows=await listFamilyMembers(auth.sub);
      if(rows===null)return send(res,503,{error:'DATABASE_URL not configured'},req);
      return send(res,200,rows,req);
    }catch(e){return send(res,503,{error:'Unable to load family profiles'},req);}
  }
  if(url.pathname==='/api/family-members'&&req.method==='POST')return parseBody(req,async(err,data)=>{
    const auth=requireAuth(req,res);if(!auth)return;
    if(err)return send(res,400,{error:'Invalid JSON'},req);
    try{
      const saved=await createFamilyMember(auth.sub,data);
      if(!saved)return send(res,503,{error:'DATABASE_URL not configured'},req);
      return send(res,201,saved,req);
    }catch(e){
      if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);
      return send(res,503,{error:'Unable to create family profile'},req);
    }
  });
  const familyRevokeMatch=url.pathname.match(/^\/api\/family-members\/(\d+)$/);
  if(familyRevokeMatch&&req.method==='DELETE'){
    const auth=requireAuth(req,res);if(!auth)return;
    try{
      const saved=await revokeFamilyMember(auth.sub,Number(familyRevokeMatch[1]));
      return send(res,200,saved,req);
    }catch(e){
      if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);
      return send(res,503,{error:'Unable to revoke family profile'},req);
    }
  }
  if(url.pathname==='/api/family-consent-requests'&&req.method==='GET'){
    const auth=requireAuth(req,res);if(!auth)return;
    try{
      const rows=await listFamilyConsentRequests(auth.sub);
      if(rows===null)return send(res,503,{error:'DATABASE_URL not configured'},req);
      return send(res,200,rows,req);
    }catch(e){return send(res,503,{error:'Unable to load consent requests'},req);}
  }
  const familyConsentMatch=url.pathname.match(/^\/api\/family-members\/(\d+)\/verify-consent$/);
  if(familyConsentMatch&&req.method==='POST')return parseBody(req,async(err,data)=>{
    const auth=requireAuth(req,res);if(!auth)return;
    if(err)return send(res,400,{error:'Invalid JSON'},req);
    try{
      const saved=await verifyAdultFamilyMemberConsent(Number(familyConsentMatch[1]),auth.sub,data.scopes||[]);
      return send(res,200,saved,req);
    }catch(e){
      if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);
      return send(res,503,{error:'Unable to record family-member consent'},req);
    }
  });


  const publicAvailabilityMatch=url.pathname.match(/^\/api\/doctors\/(\d+)\/availability$/);
  if(publicAvailabilityMatch&&req.method==='GET'){
    const doctorId=Number(publicAvailabilityMatch[1]);
    if(!Number.isSafeInteger(doctorId)||doctorId<=0)return send(res,422,{error:'doctorId must be a positive integer'},req);
    const fromRaw=url.searchParams.get('from');
    const toRaw=url.searchParams.get('to');
    const validDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&!Number.isNaN(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
    if(!validDate(fromRaw)||!validDate(toRaw))return send(res,422,{error:'from and to are required YYYY-MM-DD dates'},req);
    const from=new Date(fromRaw+'T00:00:00.000Z');
    const to=new Date(toRaw+'T00:00:00.000Z');
    if(to<=from||(to-from)>31*24*60*60*1000)return send(res,422,{error:'Date range must be 1 to 31 days'},req);
    try{
      const rows=await listPublicDoctorAvailability(doctorId,from.toISOString(),to.toISOString());
      if(rows===null)return send(res,503,{error:'DATABASE_URL not configured'},req);
      return send(res,200,rows,req);
    }catch(e){return send(res,503,{error:'Unable to load doctor availability'},req);}
  }
  if(url.pathname==='/api/doctor/availability-slots'&&req.method==='GET'){
    const doctor=verifyRoleToken(getAuthToken(req),'doctor');
    if(!doctor)return send(res,401,{error:'Doctor authentication required'},req);
    const fromRaw=url.searchParams.get('from');
    const toRaw=url.searchParams.get('to');
    const validFilter=value=>value===null||(
      typeof value==='string'&&!Number.isNaN(Date.parse(value))&&
      value.length<=40
    );
    if(!validFilter(fromRaw)||!validFilter(toRaw))return send(res,422,{error:'from and to must be valid date/time filters'},req);
    const from=fromRaw===null?null:new Date(fromRaw);
    const to=toRaw===null?null:new Date(toRaw);
    if((from&&Number.isNaN(from.getTime()))||(to&&Number.isNaN(to.getTime()))||
       (from&&to&&(to<=from||(to-from)>90*24*60*60*1000))){
      return send(res,422,{error:'Availability query range must be positive and no longer than 90 days'},req);
    }
    try{
      const rows=await listDoctorAvailabilitySlots(
        doctor.sub,from?from.toISOString():null,to?to.toISOString():null
      );
      if(rows===null)return send(res,503,{error:'DATABASE_URL not configured'},req);
      return send(res,200,rows,req);
    }catch(e){return send(res,503,{error:'Unable to load doctor availability'},req);}
  }
  if(url.pathname==='/api/doctor/availability-slots'&&req.method==='POST')return parseBody(req,async(err,data)=>{
    const doctor=verifyRoleToken(getAuthToken(req),'doctor');
    if(!doctor)return send(res,401,{error:'Doctor authentication required'},req);
    if(err)return send(res,400,{error:'Invalid JSON'},req);
    try{
      const saved=await createDoctorAvailabilitySlot(doctor.sub,data);
      if(!saved)return send(res,503,{error:'DATABASE_URL not configured'},req);
      return send(res,201,saved,req);
    }catch(e){
      if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);
      return send(res,503,{error:'Unable to publish availability slot'},req);
    }
  });
  const availabilityCancelMatch=url.pathname.match(/^\/api\/doctor\/availability-slots\/(\d+)$/);
  if(availabilityCancelMatch&&req.method==='DELETE'){
    const doctor=verifyRoleToken(getAuthToken(req),'doctor');
    if(!doctor)return send(res,401,{error:'Doctor authentication required'},req);
    try{
      const saved=await cancelDoctorAvailabilitySlot(doctor.sub,Number(availabilityCancelMatch[1]));
      return send(res,200,saved,req);
    }catch(e){
      if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);
      return send(res,503,{error:'Unable to cancel availability slot'},req);
    }
  }

  if(url.pathname==='/api/doctors'&&req.method==='GET'){try{const rows=await listDoctors();if(rows===null)return send(res,503,{error:'DATABASE_URL not configured'},req);return send(res,200,rows,req);}catch(e){return send(res,503,{error:'Unable to load doctors'},req);}}
  if(url.pathname==='/api/db/health'&&req.method==='GET'){try{const db=await getDb();if(!db)return send(res,503,{ok:false,error:'DATABASE_URL not configured'},req);await db.query('SELECT 1');return send(res,200,{ok:true,database:'connected'},req);}catch(e){return send(res,503,{ok:false,error:'Database unavailable'},req);}}
  if(url.pathname==='/api/auth/request-otp'&&req.method==='POST')return parseBody(req,async(err,data)=>{
    if(!await enforceAuthRateLimit(req,res,'otp:ip',getTrustedClientIp(req),10))return;
    if(err||!data?.phone)return send(res,400,{error:'phone is required'},req);
    try{
      const result=await issueOtp(data.phone);
      return send(res,200,{message:'OTP sent',...result},req);
    }catch(e){
      if(e instanceof AuthError)return send(res,e.statusCode,{error:e.message},req);
      return send(res,502,{error:'Unable to send OTP'},req);
    }
  });
  if(url.pathname==='/api/auth/verify-otp'&&req.method==='POST')return parseBody(req,async(err,data)=>{
    if(!await enforceAuthRateLimit(req,res,'otp-verify:ip',getTrustedClientIp(req),30))return;
    if(err||!data?.phone||!data?.otp)return send(res,400,{error:'phone and otp are required'},req);
    try{
      if(!await verifyOtp(data.phone,String(data.otp)))return send(res,401,{error:'Invalid or expired OTP'},req);
      const db=await getDb();
      if(db){
        const name=typeof data.name==='string'&&data.name.trim()?data.name.trim().slice(0,120):'Patient';
        await db.query(
          `INSERT INTO patients (name, phone) VALUES ($1,$2)
           ON CONFLICT (phone) DO UPDATE SET name=CASE WHEN $1 <> 'Patient' THEN EXCLUDED.name ELSE patients.name END`,
          [name,data.phone]
        );
      }
      return send(res,200,{token:createToken(data.phone),user:{phone:data.phone,name:typeof data.name==='string'&&data.name.trim()?data.name.trim().slice(0,120):'Patient'}},req);
    }catch(e){
      if(e instanceof AuthError)return send(res,e.statusCode,{error:e.message},req);
      return send(res,503,{error:'Unable to create secure session'},req);
    }
  });
  if(url.pathname==='/api/doctor/auth/request-otp'&&req.method==='POST')return parseBody(req,async(err,data)=>{
    if(!await enforceAuthRateLimit(req,res,'otp:ip',getTrustedClientIp(req),10))return;
    if(err||!data?.phone)return send(res,400,{error:'phone is required'},req);
    try{
      const doctor=await getDoctorByPhone(data.phone);
      if(doctor===null)return send(res,503,{error:'DATABASE_URL not configured'},req);
      if(!doctor)return send(res,404,{error:'Doctor identity is not provisioned'},req);
      const result=await issueOtp(data.phone);
      return send(res,200,{message:'OTP sent',...result,doctor:{id:doctor.id,name:doctor.name,specialty:doctor.specialty}},req);
    }catch(e){
      if(e instanceof AuthError)return send(res,e.statusCode,{error:e.message},req);
      return send(res,502,{error:'Unable to send doctor OTP'},req);
    }
  });
  if(url.pathname==='/api/doctor/auth/verify-otp'&&req.method==='POST')return parseBody(req,async(err,data)=>{
    if(!await enforceAuthRateLimit(req,res,'otp-verify:ip',getTrustedClientIp(req),30))return;
    if(err||!data?.phone||!data?.otp)return send(res,400,{error:'phone and otp are required'},req);
    try{
      if(!await verifyOtp(data.phone,String(data.otp)))return send(res,401,{error:'Invalid or expired OTP'},req);
      const doctor=await getDoctorByPhone(data.phone);
      if(!doctor)return send(res,404,{error:'Doctor identity is not provisioned'},req);
      return send(res,200,{token:createDoctorToken(data.phone),user:{id:doctor.id,name:doctor.name,specialty:doctor.specialty,phone:doctor.phone,role:'doctor'}},req);
    }catch(e){
      if(e instanceof AuthError)return send(res,e.statusCode,{error:e.message},req);
      return send(res,503,{error:'Unable to create doctor session'},req);
    }
  });
  if(url.pathname==='/api/doctor/appointments'&&req.method==='GET'){const doctor=verifyRoleToken(getAuthToken(req),'doctor');if(!doctor)return send(res,401,{error:'Doctor authentication required'},req);try{const rows=await listDoctorAppointments(doctor.sub);if(rows===null)return send(res,503,{error:'DATABASE_URL not configured'},req);return send(res,200,rows,req);}catch(e){return send(res,503,{error:'Unable to load doctor appointments'},req);}}
  const doctorStatusMatch=url.pathname.match(/^\/api\/doctor\/appointments\/(\d+)\/status$/);
  if(doctorStatusMatch&&req.method==='PATCH')return parseBody(req,async(err,data)=>{const doctor=verifyRoleToken(getAuthToken(req),'doctor');if(!doctor)return send(res,401,{error:'Doctor authentication required'},req);if(err)return send(res,400,{error:'Invalid JSON'},req);try{const saved=await updateDoctorAppointmentStatus(Number(doctorStatusMatch[1]),doctor.sub,data.status);return send(res,200,saved,req);}catch(e){if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);return send(res,503,{error:'Unable to update doctor appointment'},req);}});
  if(url.pathname==='/api/admin/payment/status'&&req.method==='GET'){
    if(!requireAdmin(req,res))return;
    return send(res,200,getPaymentProviderStatus(),req);
  }
  if(url.pathname==='/api/admin/otp/status'&&req.method==='GET'){
    if(!requireAdmin(req,res))return;
    return send(res,200,getOtpProviderStatus(),req);
  }
  if(url.pathname==='/api/admin/integrations/status'&&req.method==='GET'){
    if(!requireAdmin(req,res))return;
    return send(res,200,getIntegrationReadiness(),req);
  }
  if(url.pathname==='/api/admin/doctors'&&req.method==='GET'){
    if(!requireAdmin(req,res))return;
    try{const rows=await listAdminDoctors();if(rows===null)return send(res,503,{error:'DATABASE_URL not configured'},req);return send(res,200,rows,req);}
    catch(e){return send(res,503,{error:'Unable to load doctors'},req);}
  }
  if(url.pathname==='/api/admin/doctors'&&req.method==='POST'){
    if(!requireAdmin(req,res))return;
    return parseBody(req,async(err,data)=>{
      if(err)return send(res,400,{error:'Invalid JSON'},req);
      try{const saved=await createDoctor(data);if(saved)return send(res,201,saved,req);return send(res,503,{error:'DATABASE_URL not configured'},req);}
      catch(e){if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);return send(res,503,{error:'Unable to register doctor'},req);}
    });
  }
  if(url.pathname==='/api/admin/login'&&req.method==='POST')return parseBody(req,async(err,data)=>{
    if(!await enforceAuthRateLimit(req,res,'admin:ip',getTrustedClientIp(req),30))return;
    const email=typeof data?.email==='string'?data.email.trim().toLowerCase().slice(0,254):'';
    if(!await enforceAuthRateLimit(req,res,'admin:email',email||'(missing)',8))return;
    if(err)return send(res,400,{error:'Invalid JSON'},req);
    try{
      if(!verifyAdminCredentials(email,data?.password))return send(res,401,{error:'Invalid admin credentials'},req);
      return send(res,200,{token:createAdminToken(email),user:{email,role:'admin'}},req);
    }catch(e){
      if(e instanceof AuthError)return send(res,e.statusCode,{error:e.message},req);
      return send(res,503,{error:'Unable to create admin session'},req);
    }
  });
  if(url.pathname==='/api/admin/appointments'&&req.method==='GET'){if(!requireAdmin(req,res))return;try{const rows=await listAppointments();if(rows===null)return send(res,503,{error:'DATABASE_URL not configured'},req);return send(res,200,rows,req);}catch(e){return send(res,503,{error:'Unable to load admin appointments'},req);}}
  if(url.pathname==='/api/emergency'&&req.method==='GET')return send(res,200,emergencyResponse(),req);
  if(url.pathname==='/api/hospitals/nearby'&&req.method==='GET'){try{const {latitude,longitude}=validateCoordinates(url.searchParams.get('latitude'),url.searchParams.get('longitude'));const rows=await listNearbyHospitals(latitude,longitude,url.searchParams.get('radiusKm')||25,url.searchParams.get('limit')||20);if(rows===null)return send(res,503,{error:'Hospital directory database is not configured'},req);return send(res,200,{latitude,longitude,radiusKm:Number(url.searchParams.get('radiusKm')||25),hospitals:rows},req);}catch(e){if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);return send(res,503,{error:'Unable to load nearby hospitals'},req);}}
  if(url.pathname==='/api/appointments'&&req.method==='GET'){const auth=requireAuth(req,res);if(!auth)return;const requestedPhone=url.searchParams.get('phone');if(requestedPhone&&requestedPhone!==auth.sub)return send(res,403,{error:'Patient access denied'},req);try{const rows=await listAppointments(auth.sub);if(rows===null)return send(res,503,{error:'DATABASE_URL not configured'},req);return send(res,200,rows,req);}catch(e){return send(res,503,{error:'Unable to load appointments'},req);}}
  const statusMatch=url.pathname.match(/^\/api\/appointments\/(\d+)\/status$/);
  if(statusMatch&&req.method==='PATCH')return parseBody(req,async(err,data)=>{if(!isAuthorizedAdmin(req))return send(res,403,{error:'Admin authorization required'},req);if(err)return send(res,400,{error:'Invalid JSON'},req);try{const saved=await updateAppointmentStatus(Number(statusMatch[1]),data.status);if(saved)return send(res,200,saved,req);return send(res,503,{error:'DATABASE_URL not configured'},req);}catch(e){if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);return send(res,503,{error:'Unable to update appointment status'},req);}});
  if(url.pathname==='/api/appointments'&&req.method==='POST')return parseBody(req,async(err,data)=>{const auth=requireAuth(req,res);if(!auth)return;if(err)return send(res,400,{error:'Invalid JSON'},req);if(!data.patientName||!data.phone||!data.doctorId||(!data.slotId&&!data.appointmentAt))return send(res,422,{error:'patientName, phone, doctorId and a published availability slot are required'},req);if(data.phone!==auth.sub)return send(res,403,{error:'Patient access denied'},req);try{const saved=await createAppointment(data);if(saved)return send(res,201,saved,req);}catch(e){if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);return send(res,503,{error:'Unable to save appointment'},req);}return send(res,503,{error:'DATABASE_URL not configured'},req);});
  if(url.pathname==='/api/prescriptions'&&req.method==='GET'){const auth=requireAuth(req,res);if(!auth)return;const phone=url.searchParams.get('phone');if(!phone)return send(res,422,{error:'phone is required'},req);if(phone!==auth.sub)return send(res,403,{error:'Patient access denied'},req);try{const rows=await listPrescriptions(phone);if(rows===null)return send(res,503,{error:'DATABASE_URL not configured'},req);return send(res,200,rows,req);}catch(e){return send(res,503,{error:'Unable to load prescriptions'},req);}}
  if(url.pathname==='/api/prescriptions'&&req.method==='POST')return parseBody(req,async(err,data)=>{
    if(err)return send(res,400,{error:'Invalid JSON'},req);
    const doctor=verifyRoleToken(getAuthToken(req),'doctor');
    if(!doctor)return send(res,401,{error:'Doctor authentication required'},req);
    data.doctorPhone=doctor.sub;
    try{
      const saved=await createPrescription(data);
      if(saved)return send(res,201,saved,req);
      return send(res,503,{error:'DATABASE_URL not configured'},req);
    }catch(e){
      if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);
      return send(res,503,{error:'Unable to save prescription'},req);
    }
  });
  if(url.pathname==='/api/health-records'&&req.method==='GET'){const auth=requireAuth(req,res);if(!auth)return;const phone=url.searchParams.get('phone');if(!phone)return send(res,422,{error:'phone is required'},req);if(phone!==auth.sub)return send(res,403,{error:'Patient access denied'},req);try{const rows=await listHealthRecords(phone);if(rows===null)return send(res,503,{error:'DATABASE_URL not configured'},req);return send(res,200,rows,req);}catch(e){return send(res,503,{error:'Unable to load health records'},req);}}
  if(url.pathname==='/api/health-records'&&req.method==='POST')return parseBody(req,async(err,data)=>{
    if(err)return send(res,400,{error:'Invalid JSON'},req);
    const doctor=verifyRoleToken(getAuthToken(req),'doctor');
    if(!doctor)return send(res,401,{error:'Doctor authentication required'},req);
    data.doctorPhone=doctor.sub;
    try{
      const saved=await createHealthRecord(data);
      if(saved)return send(res,201,saved,req);
      return send(res,503,{error:'DATABASE_URL not configured'},req);
    }catch(e){
      if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);
      return send(res,503,{error:'Unable to save health record'},req);
    }
  });
  if(url.pathname==='/api/admin/lab-orders'&&req.method==='GET'){
    if(!requireAdmin(req,res))return;
    try{
      const rows=await listAdminLabOrders();
      if(rows===null)return send(res,503,{error:'DATABASE_URL not configured'},req);
      return send(res,200,rows,req);
    }catch(e){
      return send(res,503,{error:'Unable to load admin lab orders'},req);
    }
  }
  const labPriceMatch=url.pathname.match(/^\/api\/admin\/lab-orders\/(\d+)\/amount$/);
  if(labPriceMatch&&req.method==='PATCH')return parseBody(req,async(err,data)=>{
    if(!requireAdmin(req,res))return;
    if(err)return send(res,400,{error:'Invalid JSON'},req);
    try{
      const saved=await updateLabOrderAmount(Number(labPriceMatch[1]),data.amount);
      if(saved)return send(res,200,saved,req);
      return send(res,503,{error:'DATABASE_URL not configured'},req);
    }catch(e){
      if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);
      return send(res,503,{error:'Unable to update lab price'},req);
    }
  });
  if(url.pathname==='/api/lab-orders'&&req.method==='GET'){const auth=requireAuth(req,res);if(!auth)return;const phone=url.searchParams.get('phone');if(!phone)return send(res,422,{error:'phone is required'},req);if(phone!==auth.sub)return send(res,403,{error:'Patient access denied'},req);try{const rows=await listLabOrders(phone);if(rows===null)return send(res,503,{error:'DATABASE_URL not configured'},req);return send(res,200,rows,req);}catch(e){return send(res,503,{error:'Unable to load lab orders'},req);}}
  if(url.pathname==='/api/lab-orders'&&req.method==='POST')return parseBody(req,async(err,data)=>{const auth=requireAuth(req,res);if(!auth)return;if(err)return send(res,400,{error:'Invalid JSON'},req);if(data.phone!==auth.sub)return send(res,403,{error:'Patient access denied'},req);try{const saved=await createLabOrder(data);if(saved)return send(res,201,saved,req);return send(res,503,{error:'DATABASE_URL not configured'},req);}catch(e){if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);return send(res,503,{error:'Unable to save lab order'},req);}});
  const labPaymentMatch=url.pathname.match(/^\/api\/lab-orders\/(\d+)\/payment$/);
  if(labPaymentMatch&&req.method==='POST')return parseBody(req,async(err,_data)=>{
    const auth=requireAuth(req,res);
    if(!auth)return;
    if(err)return send(res,400,{error:'Invalid JSON'},req);
    try{
      const saved=await createPaymentForLabOrder(auth.sub,Number(labPaymentMatch[1]));
      if(saved)return send(res,200,saved,req);
      return send(res,503,{error:'DATABASE_URL not configured'},req);
    }catch(e){
      if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);
      return send(res,503,{error:'Unable to create lab payment'},req);
    }
  });
  const labStatusMatch=url.pathname.match(/^\/api\/lab-orders\/(\d+)\/status$/);
  if(labStatusMatch&&req.method==='PATCH')return parseBody(req,async(err,data)=>{if(!isAuthorizedAdmin(req))return send(res,403,{error:'Admin authorization required'},req);if(err)return send(res,400,{error:'Invalid JSON'},req);try{const saved=await updateLabOrderStatus(Number(labStatusMatch[1]),data.status);if(saved)return send(res,200,saved,req);return send(res,503,{error:'DATABASE_URL not configured'},req);}catch(e){if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);return send(res,503,{error:'Unable to update lab order status'},req);}});
  if(url.pathname==='/api/payments'&&req.method==='GET'){const auth=requireAuth(req,res);if(!auth)return;const phone=url.searchParams.get('phone');if(!phone)return send(res,422,{error:'phone is required'},req);if(phone!==auth.sub)return send(res,403,{error:'Patient access denied'},req);try{const rows=await listPayments(phone);if(rows===null)return send(res,503,{error:'DATABASE_URL not configured'},req);return send(res,200,rows,req);}catch(e){return send(res,503,{error:'Unable to load payments'},req);}}
  if(url.pathname==='/api/payments'&&req.method==='POST')return parseBody(req,async(err,data)=>{const auth=requireAuth(req,res);if(!auth)return;if(err)return send(res,400,{error:'Invalid JSON'},req);if(data.phone!==auth.sub)return send(res,403,{error:'Patient access denied'},req);try{const saved=await createPayment(data);if(saved)return send(res,201,saved,req);return send(res,503,{error:'DATABASE_URL not configured'},req);}catch(e){if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);return send(res,503,{error:'Unable to create payment'},req);}});
  const paymentOrderMatch=url.pathname.match(/^\/api\/payments\/(\d+)\/order$/);
  if(paymentOrderMatch&&req.method==='POST')return parseBody(req,async(err,data)=>{const auth=requireAuth(req,res);if(!auth)return;if(err)return send(res,400,{error:'Invalid JSON'},req);try{const db=await getDb();if(!db)return send(res,503,{error:'DATABASE_URL not configured'},req);const payment=await getPaymentById(Number(paymentOrderMatch[1]));if(!payment)return send(res,404,{error:'Payment not found'},req);if(payment.phone!==auth.sub)return send(res,403,{error:'Payment does not belong to patient'},req);if(payment.provider_order_id)return send(res,200,{payment,order:{provider:payment.provider,keyId:(process.env.RAZORPAY_KEY_ID||'').trim(),orderId:payment.provider_order_id,amount:Math.round(Number(payment.amount)*100),currency:payment.currency}},req);const order=await createPaymentGatewayOrder({amount:payment.amount,currency:payment.currency,receipt:`payment_${payment.id}`});const saved=await setProviderOrderId(payment.id,order.provider,order.orderId);return send(res,200,{payment:saved,order:{provider:order.provider,keyId:order.keyId,orderId:order.orderId,amount:order.amount,currency:order.currency}},req);}catch(e){if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);return send(res,502,{error:'Unable to create payment gateway order'},req);}});
  const paymentVerifyMatch=url.pathname.match(/^\/api\/payments\/(\d+)\/verify$/);
  if(paymentVerifyMatch&&req.method==='POST')return parseBody(req,async(err,data)=>{
    const auth=requireAuth(req,res);
    if(!auth)return;
    if(err)return send(res,400,{error:'Invalid JSON'},req);
    try{
      const db=await getDb();
      if(!db)return send(res,503,{error:'DATABASE_URL not configured'},req);
      const payment=await getPaymentById(Number(paymentVerifyMatch[1]));
      if(!payment)return send(res,404,{error:'Payment not found'},req);
      if(payment.phone!==auth.sub)return send(res,403,{error:'Payment does not belong to patient'},req);
      if(payment.provider!=='razorpay'||!payment.provider_order_id)return send(res,409,{error:'Razorpay order has not been created'},req);
      if(data.razorpay_order_id!==payment.provider_order_id)return send(res,422,{error:'Razorpay order does not match this payment'},req);

      const verified=await verifyRazorpayCheckout({
        orderId:payment.provider_order_id,
        paymentId:data.razorpay_payment_id,
        signature:data.razorpay_signature,
        expectedAmount:payment.amount,
        expectedCurrency:payment.currency
      });
      if(verified.status==='pending')return send(res,202,{ok:false,status:'pending',message:'Payment is not captured yet. Refresh status; do not create another order.'},req);
      if(payment.status==='paid'){
        if(payment.provider_payment_id===verified.providerPaymentId)return send(res,200,{ok:true,duplicate:true,status:'paid'},req);
        return send(res,409,{ok:false,needsReconciliation:true},req);
      }
      const saved=await updatePaymentStatus(payment.id,verified.status,verified.providerPaymentId);
      return send(res,200,{ok:verified.status==='paid',payment:saved},req);
    }catch(e){
      if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);
      return send(res,502,{error:'Unable to verify Razorpay payment'},req);
    }
  });
  if(url.pathname==='/api/payments/webhook'&&req.method==='POST')return parseRawBody(req,async(err,rawBody)=>{
    if(err)return send(res,400,{error:'Unable to read webhook body'},req);
    const signature=req.headers['x-razorpay-signature'];
    if(!getWebhookSecret())return send(res,503,{error:'Payment webhook is not configured'},req);
    if(!verifyWebhookSignature(rawBody,signature))return send(res,401,{error:'Invalid webhook signature'},req);
    try{
      const normalized=normalizeRazorpayPaymentEvent(parseWebhookEvent(rawBody));
      if(!normalized)return send(res,200,{ok:true,ignored:true},req);
      const payment=await findPaymentByProviderOrderId(normalized.orderId);
      if(payment===null)return send(res,503,{error:'DATABASE_URL not configured'},req);
      if(!payment)return send(res,404,{error:'Payment order not found'},req);
      if(payment.provider!=='razorpay' || Math.round(Number(payment.amount)*100)!==normalized.amount || payment.currency!==normalized.currency){
        return send(res,422,{error:'Razorpay payment does not match the stored order'},req);
      }
      if(payment.status==='refunded' ||
         (payment.status==='paid' && normalized.status==='failed') ||
         (payment.status==='cancelled' && normalized.status==='failed')){
        return send(res,200,{ok:true,ignored:true},req);
      }
      if(payment.status==='paid' && normalized.status==='paid'){
        if(payment.provider_payment_id===normalized.providerPaymentId) return send(res,200,{ok:true,duplicate:true},req);
        return send(res,200,{ok:true,needsReconciliation:true},req);
      }
      const saved=await updatePaymentStatus(payment.id,normalized.status,normalized.providerPaymentId);
      return send(res,200,{ok:true,payment:saved},req);
    }catch(e){
      if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);
      return send(res,503,{error:'Unable to process payment webhook'},req);
    }
  });
  const paymentStatusMatch=url.pathname.match(/^\/api\/payments\/(\d+)\/status$/);
  if(paymentStatusMatch&&req.method==='PATCH')return parseBody(req,async(err,data)=>{if(err)return send(res,400,{error:'Invalid JSON'},req);if(!isAuthorizedPaymentStatusUpdate(req.headers))return send(res,403,{error:'Payment status update is restricted'},req);try{const saved=await updatePaymentStatus(Number(paymentStatusMatch[1]),data.status,data.providerPaymentId);if(saved)return send(res,200,saved,req);return send(res,503,{error:'DATABASE_URL not configured'},req);}catch(e){if(e.statusCode)return send(res,e.statusCode,{error:e.message},req);return send(res,503,{error:'Unable to update payment status'},req);}});
  if (url.pathname.startsWith('/api/pharmacy/')) {
    const isPharmacyAdminApi = url.pathname.startsWith('/api/pharmacy/admin/');
    const isPharmacyOrderStatus = req.method === 'PATCH' && /^\/api\/pharmacy\/orders\/\d+\/status$/.test(url.pathname);
    let adminClaims = null;
    let patientClaims = null;

    // Match the existing API security model: protected routes require role tokens in every environment.
    if (isPharmacyAdminApi || isPharmacyOrderStatus) {
      adminClaims = requireAdmin(req, res);
      if (!adminClaims) return;
    }
    if (url.pathname === '/api/pharmacy/orders' && ['GET', 'POST'].includes(req.method)) {
      patientClaims = requireAuth(req, res);
      if (!patientClaims) return;
    }

    const handled = await handlePharmacyRoute(req, res, url, {
      send: (code, data) => send(res, code, data, req),
      parseBody,
      auth: patientClaims ? { phone: patientClaims.sub } : null,
      admin: Boolean(adminClaims)
    });
    if (handled !== false) return;
  }
  send(res,404,{error:'Not found'},req);
});
server.listen(PORT,()=>console.log(`Ayansha API running on ${PORT}`));
