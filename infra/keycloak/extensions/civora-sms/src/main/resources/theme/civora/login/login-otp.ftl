<#import "template.ftl" as layout>
<#import "field.ftl" as field>
<#import "buttons.ftl" as buttons>
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('totp'); section>
<!-- template: login-otp.ftl -->

    <#if section="header">
        ${msg("doLogIn")}
    <#elseif section="form">
        <form id="kc-otp-login-form" class="${properties.kcFormClass!}" onsubmit="login.disabled = true; return true;" action="${url.loginAction}" method="post">
            <#if otpLogin.userOtpCredentials?size lte 1>
            <input id="selectedCredentialId" type="hidden" name="selectedCredentialId" value="${otpLogin.selectedCredentialId!''}">
            <#else>
                <div class="${properties.kcFormGroupClass!}">
                    <fieldset class="civora-devices">
                        <legend>${msg("civoraOtpDevice")}</legend>
                        <#list otpLogin.userOtpCredentials as otpCredential>
                            <label for="kc-otp-credential-${otpCredential?index}">
                                <input id="kc-otp-credential-${otpCredential?index}" type="radio" name="selectedCredentialId" value="${otpCredential.id}"<#if otpCredential.id == (otpLogin.selectedCredentialId!otpLogin.userOtpCredentials[0].id)> checked</#if>>
                                <span>${otpCredential.userLabel!msg("otp-display-name")}</span>
                            </label>
                        </#list>
                    </fieldset>
                </div>
            </#if>

            <@field.input name="otp" label=msg("loginOtpOneTime") autocomplete="one-time-code" fieldName="totp" autofocus=true />

            <@buttons.loginButton />
        </form>
    </#if>
</@layout.registrationLayout>