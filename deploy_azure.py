import json
import random
import string
import time
import urllib.request
from pathlib import Path

from azure.identity import DeviceCodeCredential
from azure.mgmt.resource.resources import ResourceManagementClient
from azure.mgmt.storage import StorageManagementClient
from azure.storage.blob import BlobServiceClient, ContentSettings, StaticWebsite

TUNER_DIR = Path(__file__).resolve().parent

FILES_TO_UPLOAD = [
    ('index.html', 'text/html; charset=utf-8'),
    ('styles.css', 'text/css; charset=utf-8'),
    ('app.js', 'application/javascript; charset=utf-8'),
    ('audio-engine.js', 'application/javascript; charset=utf-8'),
    ('manifest.json', 'application/manifest+json; charset=utf-8'),
    ('sw.js', 'application/javascript; charset=utf-8'),
    ('icons/apple-touch-icon.png', 'image/png'),
    ('icons/icon-192.png', 'image/png'),
    ('icons/icon-512.png', 'image/png'),
]

CANDIDATE_LOCATIONS = [
    'swedencentral',
    'polandcentral',
    'italynorth',
    'spaincentral',
    'westeurope',
    'northeurope',
    'germanywestcentral',
    'francecentral',
    'uksouth',
    'eastus',
    'eastus2',
    'westus2',
    'centralus',
    'southeastasia',
    'centralindia',
]


class TenantBoundCredential:
    def __init__(self, base_cred, tenant_id):
        self._cred = base_cred
        self._tid = tenant_id

    def get_token(self, *scopes, **kwargs):
        kwargs.setdefault('tenant_id', self._tid)
        return self._cred.get_token(*scopes, **kwargs)


def arm_get(token: str, url: str) -> dict:
    req = urllib.request.Request(
        url,
        headers={'Authorization': f'Bearer {token}', 'Content-Type': 'application/json'},
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode('utf-8'))


def on_device_code(verification_uri, user_code, expires_on):
    print('\n======================================================', flush=True)
    print(f'1. Откройте в браузере: {verification_uri}', flush=True)
    print(f'2. Введите код входа:   {user_code}', flush=True)
    print('======================================================\n', flush=True)


def find_subscription():
    cred = DeviceCodeCredential(
        prompt_callback=on_device_code,
        additionally_allowed_tenants=['*'],
        timeout=600,
    )
    tok = cred.get_token('https://management.azure.com/.default').token

    subs_data = arm_get(tok, 'https://management.azure.com/subscriptions?api-version=2022-12-01')
    subs = [s for s in subs_data.get('value', []) if s.get('state') == 'Enabled']
    if subs:
        return cred, subs[0]

    tenants = arm_get(tok, 'https://management.azure.com/tenants?api-version=2022-12-01').get('value', [])
    for t in tenants:
        tid = t.get('tenantId')
        if not tid:
            continue
        try:
            t_tok = cred.get_token('https://management.azure.com/.default', tenant_id=tid).token
            t_subs = [
                s
                for s in arm_get(
                    t_tok, 'https://management.azure.com/subscriptions?api-version=2022-12-01'
                ).get('value', [])
                if s.get('state') == 'Enabled'
            ]
            if t_subs:
                return TenantBoundCredential(cred, tid), t_subs[0]
        except Exception:
            continue

    raise RuntimeError('В вашем аккаунте не найдено активных подписок Azure (state=Enabled).')


def ensure_storage_provider(resource_client: ResourceManagementClient):
    prov = resource_client.providers.get('Microsoft.Storage')
    if prov.registration_state != 'Registered':
        print('Регистрирую провайдер Microsoft.Storage в подписке...', flush=True)
        resource_client.providers.register('Microsoft.Storage')
        for _ in range(30):
            time.sleep(3)
            prov = resource_client.providers.get('Microsoft.Storage')
            if prov.registration_state == 'Registered':
                break


def main():
    cred, sub = find_subscription()
    sub_id = sub['subscriptionId']
    sub_name = sub.get('displayName', sub_id)
    print(f'Успешный вход! Подписка: {sub_name} ({sub_id})', flush=True)

    resource_client = ResourceManagementClient(cred, sub_id)
    storage_client = StorageManagementClient(cred, sub_id)

    ensure_storage_provider(resource_client)

    existing_rgs = list(resource_client.resource_groups.list())
    preferred_locs = []
    try:
        for sa in storage_client.storage_accounts.list():
            if sa.location and sa.location not in preferred_locs:
                preferred_locs.append(sa.location)
    except Exception:
        pass
    for rg in existing_rgs:
        if rg.location and rg.location not in preferred_locs:
            preferred_locs.append(rg.location)
    for loc in CANDIDATE_LOCATIONS:
        if loc not in preferred_locs:
            preferred_locs.append(loc)

    rg_name = 'guitar-tuner-rg'

    if not resource_client.resource_groups.check_existence(rg_name):
        for loc in preferred_locs:
            try:
                resource_client.resource_groups.create_or_update(rg_name, {'location': loc})
                print(f'Создана группа ресурсов {rg_name} ({loc})', flush=True)
                break
            except Exception:
                continue

    existing_acct = None
    try:
        for a in storage_client.storage_accounts.list_by_resource_group(rg_name):
            if a.name.startswith('guitartuner') and a.kind == 'StorageV2':
                existing_acct = a
                break
    except Exception:
        pass

    acct = existing_acct
    if acct is None:
        last_err = None
        for loc in preferred_locs:
            suffix = ''.join(random.choices(string.ascii_lowercase + string.digits, k=8))
            acct_name = f'guitartuner{suffix}'
            try:
                print(f'Создаю StorageV2 хостинг {acct_name} в регионе {loc}...', flush=True)
                poller = storage_client.storage_accounts.begin_create(
                    rg_name,
                    acct_name,
                    {
                        'sku': {'name': 'Standard_LRS'},
                        'kind': 'StorageV2',
                        'location': loc,
                        'minimum_tls_version': 'TLS1_2',
                        'enable_https_traffic_only': True,
                    },
                )
                acct = poller.result()
                print(f'Storage Account успешно создан: {acct.name} ({loc})', flush=True)
                break
            except Exception as e:
                last_err = e
                print(f'Регион {loc} отклонен политикой ({type(e).__name__}), пробую следующий...', flush=True)
                continue

        if acct is None:
            raise RuntimeError(f'Не удалось создать Storage Account. Последняя ошибка: {last_err}')

    acct_name = acct.name
    try:
        keys = storage_client.storage_accounts.list_keys(rg_name, acct_name)
        account_key = keys.keys[0].value
        blob_service = BlobServiceClient(account_url=acct.primary_endpoints.blob, credential=account_key)
        blob_service.set_service_properties(
            static_website=StaticWebsite(
                enabled=True,
                index_document='index.html',
                error_document404_path='index.html',
            )
        )
    except Exception:
        blob_service = BlobServiceClient(account_url=acct.primary_endpoints.blob, credential=cred)
        blob_service.set_service_properties(
            static_website=StaticWebsite(
                enabled=True,
                index_document='index.html',
                error_document404_path='index.html',
            )
        )

    print('Режим Static Website включен!', flush=True)

    container_client = blob_service.get_container_client('$web')
    for _ in range(10):
        try:
            if not container_client.exists():
                container_client.create_container()
            break
        except Exception:
            time.sleep(2)

    print('Загружаю файлы тюнера в облако Azure...', flush=True)
    for rel_path, mime_type in FILES_TO_UPLOAD:
        local_file = TUNER_DIR / rel_path
        with open(local_file, 'rb') as f:
            data = f.read()
        cache_ctrl = 'public, max-age=86400' if rel_path.endswith('.png') else 'no-cache'
        container_client.upload_blob(
            name=rel_path,
            data=data,
            overwrite=True,
            content_settings=ContentSettings(content_type=mime_type, cache_control=cache_ctrl),
        )
        print(f'  ✓ {rel_path}', flush=True)

    acct = storage_client.storage_accounts.get_properties(rg_name, acct_name)
    web_url = acct.primary_endpoints.web
    print('\n======================================================', flush=True)
    print(f'Готовая HTTPS-ссылка для iPhone: {web_url}', flush=True)
    print('======================================================\n', flush=True)


if __name__ == '__main__':
    main()
