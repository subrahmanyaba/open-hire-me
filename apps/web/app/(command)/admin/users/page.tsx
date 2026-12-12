'use client';

import * as React from 'react';
import { UserPlus, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { EmptyState, PageHeader, QueryState } from '@/components/states';
import { useAuth } from '@/components/auth';
import type { CreateUserInput, ManagedUser } from '@/lib/api';
import { ROLE_LABEL, ROLES, type Role } from '@/lib/auth';
import { useCreateUser, useUpdateUser, useUsers } from '@/lib/queries';
import { fmtRelative } from '@/lib/utils';

/** Mirrors the API password policy (min 12 chars); the API is the authority and returns 400 otherwise. */
const MIN_PASSWORD = 12;

const selectClass =
  'h-9 w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

export default function AdminUsersPage() {
  const users = useUsers();
  return (
    <>
      <PageHeader title="Users" description="Who can sign in, with which role. Deactivated users are signed out within a minute." />
      <div className="grid gap-6 xl:grid-cols-3">
        <div className="xl:col-span-2">
          <QueryState query={users} rows={4}>
            {(items) =>
              items.length === 0 ? (
                <EmptyState icon={Users} title="No users" />
              ) : (
                <Card>
                  <UsersTable users={items} />
                </Card>
              )
            }
          </QueryState>
        </div>
        <CreateUserCard />
      </div>
    </>
  );
}

function UsersTable({ users }: { users: ManagedUser[] }) {
  const { session } = useAuth();
  const update = useUpdateUser();
  const busyId = update.isPending ? update.variables?.id : null;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>User</TableHead>
          <TableHead>Role</TableHead>
          <TableHead className="hidden md:table-cell">Last sign-in</TableHead>
          <TableHead className="text-right">Active</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {users.map((u) => {
          const self = u.id === session?.user.id;
          return (
            <TableRow key={u.id}>
              <TableCell>
                <span className="font-medium">{u.name}</span>
                {self && (
                  <Badge tone="indigo" className="ml-2 text-[10px]">
                    you
                  </Badge>
                )}
                <span className="block text-xs text-muted-foreground">{u.email}</span>
              </TableCell>
              <TableCell>
                {u.role === 'client' || self ? (
                  <span className="text-sm">
                    {ROLE_LABEL[u.role]}
                    {u.clientName ? <span className="block text-xs text-muted-foreground">{u.clientName}</span> : null}
                  </span>
                ) : (
                  <>
                    <label htmlFor={`role-${u.id}`} className="sr-only">
                      Role for {u.email}
                    </label>
                    <select
                      id={`role-${u.id}`}
                      className={`${selectClass} h-8 w-32`}
                      value={u.role}
                      disabled={busyId === u.id}
                      onChange={(e) => update.mutate({ id: u.id, patch: { role: e.target.value as Role } })}
                    >
                      <option value="recruiter">{ROLE_LABEL.recruiter}</option>
                      <option value="admin">{ROLE_LABEL.admin}</option>
                    </select>
                  </>
                )}
              </TableCell>
              <TableCell className="hidden text-muted-foreground md:table-cell">{u.lastLoginAt ? fmtRelative(u.lastLoginAt) : 'never'}</TableCell>
              <TableCell className="text-right">
                <Switch
                  checked={u.active}
                  disabled={self || busyId === u.id}
                  onCheckedChange={(active) => update.mutate({ id: u.id, patch: { active } })}
                  aria-label={`${u.active ? 'Deactivate' : 'Activate'} ${u.email}`}
                  title={self ? 'You cannot deactivate your own account' : undefined}
                />
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

const EMPTY: CreateUserInput = { email: '', name: '', password: '', role: 'recruiter', clientName: '' };

function CreateUserCard() {
  const create = useCreateUser();
  const [form, setForm] = React.useState<CreateUserInput>(EMPTY);
  const [error, setError] = React.useState<string | null>(null);
  const set = <K extends keyof CreateUserInput>(k: K, v: CreateUserInput[K]) => setForm((f) => ({ ...f, [k]: v }));

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (create.isPending) return;
    if (!form.email.trim() || !form.name.trim()) return setError('Name and email are required.');
    if (form.password.length < MIN_PASSWORD) return setError(`The password must be at least ${MIN_PASSWORD} characters.`);
    if (form.role === 'client' && !form.clientName?.trim()) return setError('A client user needs the client (company) name used on its jobs.');
    setError(null);
    const input: CreateUserInput = {
      email: form.email.trim(),
      name: form.name.trim(),
      password: form.password,
      role: form.role,
      ...(form.role === 'client' ? { clientName: form.clientName?.trim() } : {}),
    };
    create.mutate(input, { onSuccess: () => setForm(EMPTY) });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <UserPlus className="h-4 w-4" /> Add user
        </CardTitle>
        <CardDescription>Share the initial password over a secure channel.</CardDescription>
      </CardHeader>
      <CardContent>
        <form method="post" onSubmit={submit} className="space-y-3" noValidate>
          {error && (
            <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="new-name">Name</Label>
            <Input id="new-name" value={form.name} onChange={(e) => set('name', e.target.value)} maxLength={200} autoComplete="off" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="new-email">Email</Label>
            <Input id="new-email" type="email" value={form.email} onChange={(e) => set('email', e.target.value)} maxLength={254} autoComplete="off" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="new-role">Role</Label>
            <select id="new-role" className={selectClass} value={form.role} onChange={(e) => set('role', e.target.value as Role)}>
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABEL[r]}
                </option>
              ))}
            </select>
          </div>
          {form.role === 'client' && (
            <div className="space-y-1.5">
              <Label htmlFor="new-client">Client name</Label>
              <Input id="new-client" value={form.clientName ?? ''} onChange={(e) => set('clientName', e.target.value)} maxLength={200} />
              <p className="text-xs text-muted-foreground">Must equal the “client” on that company&apos;s jobs; they only see those.</p>
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="new-password">Initial password</Label>
            <Input id="new-password" type="password" value={form.password} onChange={(e) => set('password', e.target.value)} autoComplete="new-password" maxLength={256} />
            <p className="text-xs text-muted-foreground">At least {MIN_PASSWORD} characters.</p>
          </div>
          <Button type="submit" className="w-full" loading={create.isPending}>
            Create user
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
