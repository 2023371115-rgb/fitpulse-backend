# Despliegue en AWS EC2

Todo FitPulse (base de datos, API y web) corre en una sola instancia EC2 con Ubuntu 24.04.

```
Navegador / App Flutter ──► nginx :80 y :443 ──┬─► /            web Angular (PWA)
                                               └─► /api, /uploads ─► API Node.js :3000 ─► MariaDB (MySQL)
```

## Crear la instancia

1. EC2 → **Lanzar instancia** · AMI **Ubuntu Server 24.04 LTS** · tipo `t3.micro`.
2. Red: permitir **SSH**, **HTTP** y **HTTPS** desde Internet. En una instancia que ya existe: EC2 → *Seguridad* → grupo de seguridad → *Editar reglas de entrada* → agregar **HTTPS (443)** desde `0.0.0.0/0`.
3. Lanzar y esperar a que esté *En ejecución*.

## Instalar o actualizar

Conéctate con **Conectar → EC2 Instance Connect** y ejecuta:

```bash
curl -fsSL https://raw.githubusercontent.com/2023371115-rgb/fitpulse-backend/main/deploy/aws.sh | sudo bash
```

Para desplegar otra rama: `... | sudo BRANCH=mi-rama bash`.

### HTTPS y PWA

El navegador solo registra el service worker (modo sin conexión e instalación de la PWA) en HTTPS. El paso 9/9 del script pide un certificado gratuito de Let's Encrypt para `<ip-con-guiones>.sslip.io` (por ejemplo `34-228-70-230.sslip.io`, un nombre que apunta a la IP sin registrar dominio) y deja la web en:

- `https://34-228-70-230.sslip.io/` → PWA instalable y con modo sin conexión.
- `http://34.228.70.230/` → igual que antes; la app móvil y el reloj siguen usando esta dirección.

Con un dominio propio (por ejemplo de DuckDNS): `... | sudo DOMAIN=fitpulse.duckdns.org bash`. Para no pedir certificado: `HTTPS=0`. El certificado se renueva solo (`certbot.timer`).

El script se puede correr cuantas veces sea: descarga el código nuevo de GitHub, aplica la migración de la base sin borrar datos, recompila la web y reinicia los servicios. Tarda unos 8–10 minutos la primera vez (la compilación de Angular es lo más lento).

Al terminar muestra la dirección de la web y la contraseña del administrador (`admin@fitpulse.com`). Las credenciales se guardan en `/etc/fitpulse/secrets.env`.

## Comandos útiles en el servidor

| Para | Comando |
|---|---|
| Ver si la API está viva | `curl localhost/api/health` |
| Registro de la API | `sudo journalctl -u fitpulse-api -n 50` |
| Reiniciar la API | `sudo systemctl restart fitpulse-api` |
| Entrar a la base | `sudo mysql fitpulse_cloud` |
| Ver los reportes de fallos | `sudo mysql fitpulse_cloud -e "SELECT folio, status, title FROM tickets"` |

La IP pública cambia si detienes y vuelves a iniciar la instancia. Para fijarla asigna una **IP elástica**.
