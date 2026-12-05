# Sizing for Gate 0: how many attempts, from how many users, does a paired Brier comparison
# need? A simulation with stated assumptions, not a measurement. See docs/gate-0-proposal.md.
# The score sees each attempt's true odds through noise.
# noise = 0 would be perfect knowledge; large noise is nearly useless.
import random, statistics, math
random.seed(11)
sig=lambda x:1/(1+math.exp(-x))
ZSD=1.2   # spread of true log-odds between attempts
def trial(n_users, per_user, noise, user_sd=0.4):
    rows=[]
    for u in range(n_users):
        shift=random.gauss(0,user_sd)
        du=[]
        for _ in range(per_user):
            z=random.gauss(-0.2,ZSD)
            p=sig(z+shift)
            y=1 if random.random()<p else 0
            zh=z+random.gauss(0,noise)                 # what the model can see
            a=ZSD**2/(ZSD**2+noise**2)                 # honest shrink toward the mean
            s=sig(-0.2+a*(zh+0.2))
            du.append((s,y))
        rows.append(du)
    base=statistics.mean(y for du in rows for _,y in du)
    pu=[statistics.mean((base-y)**2-(s-y)**2 for s,y in du) for du in rows]
    m=statistics.mean(pu); se=statistics.stdev(pu)/math.sqrt(n_users)
    bs=statistics.mean((base-y)**2 for du in rows for _,y in du)
    return m/bs, (m-1.96*se>0), (m-1.96*se>0 and m/bs>=0.05)
print("noise -> typical Brier skill score; chance of 'better than baseline'; chance of that AND skill >= 0.05")
for noise in (99.0,4.0,2.5,1.8,1.2):
    for nu,pu in ((10,30),(15,50),(25,40),(25,60),(40,50)):
        r=[trial(nu,pu,noise) for _ in range(300)]
        print(f"noise={noise:4.1f} users={nu:3d} attempts={nu*pu:5d}  BSS={statistics.mean(x[0] for x in r):+.3f}  sig {100*sum(x[1] for x in r)/300:5.1f}%  sig+0.05 {100*sum(x[2] for x in r)/300:5.1f}%")
