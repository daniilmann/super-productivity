#define NAPI_VERSION 8
#define __STDC_WANT_LIB_EXT1__ 1
#include <node_api.h>
#include <pthread.h>
#include <string.h>

#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/Security.h>

namespace {
constexpr size_t kScopeDigestLength = 64;
constexpr size_t kMaxCredentialBytes = 12288;
constexpr napi_type_tag kPresenceTag = {0x17248e614ef040dc, 0x85e87bc386e57a54};
NSString* const kBundleID = @"io.github.daniilmann.sptelos";
NSString* const kService = @"io.github.daniilmann.sptelos.assistant.provider";

// The classic Keychain's interaction switch applies to this process. Keep the
// noninteractive section synchronous and restore the previous policy on exit.
class NoKeychainInteraction {
 public:
  NoKeychainInteraction() {
    ready_ = SecKeychainGetUserInteractionAllowed(&previous_) == errSecSuccess &&
             (!previous_ || SecKeychainSetUserInteractionAllowed(false) == errSecSuccess);
  }
  ~NoKeychainInteraction() {
    if (ready_ && previous_) SecKeychainSetUserInteractionAllowed(previous_);
  }
  explicit operator bool() const { return ready_; }

 private:
  Boolean previous_ = false;
  bool ready_ = false;
};

SecKeychainRef CopyUnlockedKeychain() {
  SecKeychainRef keychain = nullptr;
  if (SecKeychainCopyDomainDefault(kSecPreferencesDomainUser, &keychain) != errSecSuccess ||
      !keychain) {
    return nullptr;
  }
  SecKeychainStatus status = 0;
  if (SecKeychainGetStatus(keychain, &status) == errSecSuccess &&
      (status & kSecUnlockStateStatus)) {
    return keychain;
  }
  CFRelease(keychain);
  return nullptr;
}

NSString* GetAccount(napi_env env, napi_value value) {
  char digest[kScopeDigestLength + 1];
  size_t length = 0;
  if (!pthread_main_np() || !value ||
      napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok ||
      length != kScopeDigestLength ||
      napi_get_value_string_utf8(env, value, digest, sizeof(digest), &length) != napi_ok ||
      strspn(digest, "0123456789abcdef") != kScopeDigestLength ||
      ![NSBundle.mainBundle.bundleIdentifier isEqualToString:kBundleID]) {
    return nil;
  }

  // An ad-hoc re-sign or a different executable must enter through setup again.
  SecCodeRef self = nullptr;
  if (SecCodeCopySelf(kSecCSDefaultFlags, &self) != errSecSuccess) return nil;
  CFDictionaryRef signing = nullptr;
  if (SecCodeCheckValidity(self, kSecCSDefaultFlags, nullptr) == errSecSuccess) {
    SecCodeCopySigningInformation(self, kSecCSDefaultFlags, &signing);
  }
  CFRelease(self);
  NSDictionary* info = CFBridgingRelease(signing);
  if (![info[(__bridge NSString*)kSecCodeInfoIdentifier] isEqualToString:kBundleID]) return nil;
  NSData* hash = info[(__bridge NSString*)kSecCodeInfoUnique];
  if (![hash isKindOfClass:NSData.class] || hash.length != 20) return nil;
  NSMutableString* account = [NSMutableString stringWithFormat:@"%s:", digest];
  const unsigned char* bytes = static_cast<const unsigned char*>(hash.bytes);
  for (NSUInteger i = 0; i < hash.length; i++) [account appendFormat:@"%02x", bytes[i]];
  return account;
}

napi_value Undefined(napi_env env) {
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

napi_value BooleanValue(napi_env env, bool value) {
  napi_value result;
  napi_get_boolean(env, value, &result);
  return result;
}

OSStatus FindCredential(SecKeychainRef keychain, NSString* account, UInt32* length,
                        void** data, SecKeychainItemRef* item) {
  return SecKeychainFindGenericPassword(
      keychain, static_cast<UInt32>(kService.length), kService.UTF8String,
      static_cast<UInt32>(account.length), account.UTF8String, length, data, item);
}

napi_value ReadCredential(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1;
    napi_value args[1];
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 1) {
      return Undefined(env);
    }
    NSString* account = GetAccount(env, args[0]);
    if (!account) return Undefined(env);
    NoKeychainInteraction noUI;
    if (!noUI) return Undefined(env);
    SecKeychainRef keychain = CopyUnlockedKeychain();
    if (!keychain) return Undefined(env);

    UInt32 length = 0;
    void* data = nullptr;
    OSStatus status = FindCredential(keychain, account, &length, &data, nullptr);
    CFRelease(keychain);
    napi_value result = Undefined(env);
    if (status == errSecSuccess && data && length > 0 && length <= kMaxCredentialBytes) {
      napi_create_buffer_copy(env, length, data, nullptr, &result);
    }
    if (data) {
      memset_s(data, length, 0, length);
      SecKeychainItemFreeContent(nullptr, data);
    }
    return result;
  }
}

bool StoreCredential(NSString* account, void* bytes, size_t length) {
  NoKeychainInteraction noUI;
  if (!noUI) return false;
  SecKeychainRef keychain = CopyUnlockedKeychain();
  if (!keychain) return false;

  // Use Keychain Services' caller-only ACL (no access group or provisioning).
  SecAccessRef access = nullptr;
  OSStatus status = SecAccessCreate(CFSTR("SP Telos Assistant"), nullptr, &access);
  if (status == errSecSuccess && access) {
    SecKeychainItemRef item = nullptr;
    status = FindCredential(keychain, account, nullptr, nullptr, &item);
    if (status == errSecItemNotFound) {
      NSData* data = [NSData dataWithBytesNoCopy:bytes length:length freeWhenDone:NO];
      status = SecItemAdd((__bridge CFDictionaryRef)@{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecUseKeychain: (__bridge id)keychain,
        (__bridge id)kSecAttrService: kService,
        (__bridge id)kSecAttrAccount: account,
        (__bridge id)kSecAttrAccess: (__bridge id)access,
        (__bridge id)kSecValueData: data,
      }, nullptr);
    } else if (status == errSecSuccess && item) {
      // Establish the restricted ACL before replacing bytes on an existing item.
      status = SecKeychainItemSetAccess(item, access);
      if (status == errSecSuccess) {
        status = SecKeychainItemModifyAttributesAndData(
            item, nullptr, static_cast<UInt32>(length), bytes);
      }
    } else if (status == errSecSuccess) {
      status = errSecInternalComponent;
    }
    if (item) CFRelease(item);
  } else if (status == errSecSuccess) {
    status = errSecInternalComponent;
  }
  if (access) CFRelease(access);
  CFRelease(keychain);
  return status == errSecSuccess;
}
}  // namespace

@interface AssistantPresence : NSObject
@property(nonatomic, strong) LAContext* context;
@property(nonatomic, copy) NSString* account;
@property(nonatomic) BOOL cancelled;
@property(nonatomic) BOOL approved;
@end

@implementation AssistantPresence
@end

namespace {
void ReleasePresence(napi_env, void* data, void*) {
  CFRelease(data);
}

AssistantPresence* GetPresence(napi_env env, napi_value object) {
  napi_valuetype type;
  bool match = false;
  void* data = nullptr;
  if (!pthread_main_np() || !object ||
      napi_typeof(env, object, &type) != napi_ok || type != napi_object ||
      napi_check_object_type_tag(env, object, &kPresenceTag, &match) != napi_ok || !match ||
      napi_unwrap(env, object, &data) != napi_ok) {
    return nil;
  }
  return (__bridge AssistantPresence*)data;
}

void PresenceReply(napi_env env, napi_value callback, void* context, void* data) {
  if (!env || !callback) return;
  AssistantPresence* attempt = (__bridge AssistantPresence*)context;
  attempt.approved = data && !attempt.cancelled;
  napi_value result = BooleanValue(env, attempt.approved);
  napi_call_function(env, Undefined(env), callback, 1, &result, nullptr);
}

napi_value BeginPresence(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 2;
    napi_value args[2];
    napi_valuetype callbackType;
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 2 ||
        napi_typeof(env, args[1], &callbackType) != napi_ok || callbackType != napi_function) {
      return Undefined(env);
    }
    NSString* account = GetAccount(env, args[0]);
    if (!account) return Undefined(env);
    {
      NoKeychainInteraction noUI;
      if (!noUI) return Undefined(env);
      SecKeychainRef keychain = CopyUnlockedKeychain();
      if (!keychain) return Undefined(env);
      CFRelease(keychain);
    }

    LAContext* context = [LAContext new];
    context.touchIDAuthenticationAllowableReuseDuration = 0;
    if (![context canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:nullptr]) {
      return Undefined(env);
    }
    AssistantPresence* attempt = [AssistantPresence new];
    attempt.context = context;
    attempt.account = account;
    napi_value token;
    if (napi_create_object(env, &token) != napi_ok ||
        napi_type_tag_object(env, token, &kPresenceTag) != napi_ok) {
      return Undefined(env);
    }
    void* tokenData = (__bridge_retained void*)attempt;
    if (napi_wrap(env, token, tokenData, ReleasePresence, nullptr, nullptr) != napi_ok) {
      CFRelease(tokenData);
      return Undefined(env);
    }

    napi_value resource;
    if (napi_create_string_utf8(env, "assistant-presence", NAPI_AUTO_LENGTH, &resource) != napi_ok) {
      return Undefined(env);
    }
    napi_threadsafe_function reply;
    void* replyData = (__bridge_retained void*)attempt;
    if (napi_create_threadsafe_function(env, args[1], nullptr, resource, 0, 1, replyData,
                                        ReleasePresence, replyData, PresenceReply, &reply) != napi_ok) {
      CFRelease(replyData);
      return Undefined(env);
    }
    napi_unref_threadsafe_function(env, reply);
    static char approved;
    [context evaluatePolicy:LAPolicyDeviceOwnerAuthentication
            localizedReason:@"Подтвердить изменение допуска ассистента SP Telos"
                      reply:^(BOOL success, NSError*) {
      napi_call_threadsafe_function(reply, success ? &approved : nullptr, napi_tsfn_nonblocking);
      napi_release_threadsafe_function(reply, napi_tsfn_release);
    }];
    return token;
  }
}

napi_value CancelPresence(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1;
    napi_value args[1];
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok && argc == 1) {
      AssistantPresence* attempt = GetPresence(env, args[0]);
      attempt.cancelled = YES;
      [attempt.context invalidate];
    }
    return Undefined(env);
  }
}

napi_value WriteCredential(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 2;
    napi_value args[2];
    if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 2) {
      return BooleanValue(env, false);
    }
    AssistantPresence* attempt = GetPresence(env, args[0]);
    if (!attempt.approved || attempt.cancelled) return BooleanValue(env, false);

    attempt.approved = NO;
    void* bytes = nullptr;
    size_t length = 0;
    if (napi_get_buffer_info(env, args[1], &bytes, &length) != napi_ok || !bytes ||
        length == 0 || length > kMaxCredentialBytes) {
      return BooleanValue(env, false);
    }
    return BooleanValue(env, StoreCredential(attempt.account, bytes, length));
  }
}

napi_value Init(napi_env env, napi_value exports) {
  const napi_property_descriptor methods[] = {
    {"readCredential", nullptr, ReadCredential},
    {"beginPresence", nullptr, BeginPresence},
    {"cancelPresence", nullptr, CancelPresence},
    {"writeCredential", nullptr, WriteCredential},
  };
  if (napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods) !=
      napi_ok) {
    return nullptr;
  }
  return exports;
}
}  // namespace

NAPI_MODULE(assistant_keychain, Init)
