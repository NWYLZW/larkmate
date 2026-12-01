// Suggestions are informational only; the caller decides whether login is authorized.
export function loginRecoveryAdvice(error,{direct=true,environmentCookie=false,customCredentials=false,qrAvailable=typeof process.getuid==='function'}={}) {
  if(!direct||environmentCookie)return null;
  const missing=error?.code==='CREDENTIALS_UNAVAILABLE'&&error.details?.reason==='not_configured';
  const expired=error?.code==='AUTH_FAILED'||(error?.code==='REQUEST_FAILED'&&error.details?.operation==='authenticate'&&error.details?.httpStatus===401);
  if(!missing&&!expired)return null;
  if(!qrAvailable)return {kind:'login_required',action:'configure_login',reuseCredentialsFile:!!customCredentials,
    message:'Configure the user login on this device using the installation guide.'};
  return {kind:'login_required',action:'login-qr',reuseCredentialsFile:!!customCredentials,
    message:customCredentials?'Sign in with login-qr using the same --credentials-file.':'Sign in with larkmate login-qr to continue.'};
}
